"""RDS Review Hub - media review and approval tool (Flask server + JSON storage)."""
import csv
import io
import json
import os
import re
import secrets
import threading
import time
import uuid
from pathlib import Path

from flask import Flask, Response, abort, jsonify, request, send_from_directory
from werkzeug.exceptions import HTTPException

BASE = Path(__file__).parent
DATA = BASE / "data"
UPLOADS = DATA / "uploads"
DB = DATA / "db.json"
UPLOADS.mkdir(parents=True, exist_ok=True)

KINDS = {
    "png": "image", "jpg": "image", "jpeg": "image", "gif": "image", "webp": "image", "bmp": "image",
    "mp4": "video", "webm": "video", "m4v": "video", "mov": "video", "ogv": "video",
    "pdf": "pdf",
}
STATUSES = {"pending", "changes", "approved"}
STATUS_LABEL = {"pending": "Needs review", "changes": "Changes requested", "approved": "Approved"}

app = Flask(__name__, static_folder="static", static_url_path="/static")
app.config["MAX_CONTENT_LENGTH"] = 10 * 1024 ** 3  # 10 GB per upload request
lock = threading.RLock()


# ---------- storage ----------
def load():
    if DB.exists():
        return json.loads(DB.read_text("utf-8"))
    return {"projects": [], "items": []}


def save(db):
    tmp = DB.with_suffix(".tmp")
    tmp.write_text(json.dumps(db, indent=1), "utf-8")
    os.replace(tmp, DB)


def new_id():
    return uuid.uuid4().hex[:12]


def find(rows, rid):
    for r in rows:
        if r["id"] == rid:
            return r
    abort(404, "Not found")


def text_of(body, key, limit, required=False):
    val = str(body.get(key) or "").strip()[:limit]
    if required and not val:
        abort(400, f"{key} is required")
    return val


def store_file(f):
    ext = f.filename.rsplit(".", 1)[-1].lower() if "." in f.filename else ""
    kind = KINDS.get(ext)
    if not kind:
        return None
    name = f"{uuid.uuid4().hex}.{ext}"
    f.save(UPLOADS / name)
    return {"file": name, "kind": kind, "origName": os.path.basename(f.filename)[:200]}


def remove_files(db, gone):
    """Delete the upload files of items being removed, unless a remaining item (e.g. a copy) still uses them."""
    gone_ids = {i["id"] for i in gone}
    kept = {v["file"] for i in db["items"] if i["id"] not in gone_ids for v in i["versions"]}
    for f in {v["file"] for i in gone for v in i["versions"]} - kept:
        try:
            (UPLOADS / f).unlink()
        except OSError:
            pass


def num(v):
    try:
        return min(1.0, max(0.0, float(v)))
    except (TypeError, ValueError):
        abort(400, "Bad annotation")


def clean_shape(s, nested=False):
    if not s:
        return None
    if not isinstance(s, dict):
        abort(400, "Bad annotation")
    t = s.get("type")
    if t == "group" and not nested:
        items = s.get("items")
        if not isinstance(items, list) or not 1 <= len(items) <= 50:
            abort(400, "Bad annotation")
        return {"type": t, "items": [clean_shape(i, True) or abort(400, "Bad annotation") for i in items]}
    if t == "pin":
        return {"type": t, "x": num(s.get("x")), "y": num(s.get("y"))}
    if t == "rect":
        return {"type": t, **{k: num(s.get(k)) for k in ("x", "y", "w", "h")}}
    if t == "arrow":
        return {"type": t, **{k: num(s.get(k)) for k in ("x1", "y1", "x2", "y2")}}
    if t == "pen":
        pts = s.get("pts")
        if not isinstance(pts, list) or len(pts) < 2:
            abort(400, "Bad annotation")
        return {"type": t, "pts": [[round(num(p[0]), 4), round(num(p[1]), 4)] for p in pts[:3000]]}
    abort(400, "Bad annotation")


# ---------- output shapes ----------
def item_out(it):
    out = dict(it)
    out["versions"] = [dict(v, url=f"/media/{v['file']}") for v in it["versions"]]
    return out


def item_summary(it):
    last = len(it["versions"])
    return {
        "id": it["id"], "name": it["name"], "kind": it["kind"], "status": it["status"],
        "created": it["created"], "versions": last,
        "url": f"/media/{it['versions'][-1]['file']}",
        "open": sum(1 for c in it["comments"] if c["version"] == last and not c["resolved"]),
    }


def project_out(db, p):
    items = [i for i in db["items"] if i["projectId"] == p["id"]]
    counts = {s: sum(1 for i in items if i["status"] == s) for s in STATUSES}
    cover = next((i for i in items if i["kind"] == "image"), None) or next(
        (i for i in items if i["kind"] == "video"), None)
    comments = [c for i in items for c in i["comments"]]
    week_ago = time.time() - 7 * 86400
    return dict(
        p, total=len(items), counts=counts,
        client=p.get("client") or "RDS", folder=p.get("folder") or "Unspecified",
        state=p.get("state") or "active", members=p.get("members") or [],
        labels=p.get("labels") or [], trashed=p.get("trashed"),
        shares=sum(1 for s in p.get("shares", []) if share_live(s)),
        files=[i["name"] for i in items], comments=len(comments),
        markups=sum(1 for c in comments if c["shape"]),
        openMarkups=sum(1 for c in comments if c["shape"] and not c["resolved"]),
        recent=sum(1 for c in comments if c["created"] > week_ago),
        open=sum(item_summary(i)["open"] for i in items),
        cover={"kind": cover["kind"], "url": f"/media/{cover['versions'][-1]['file']}"} if cover else None,
    )


# ---------- pages & media ----------
@app.get("/")
def index():
    return send_from_directory(app.static_folder, "index.html")


@app.get("/media/<path:name>")
def media(name):
    return send_from_directory(UPLOADS, name, conditional=True)


@app.errorhandler(HTTPException)
def http_error(e):
    return jsonify(error=e.description), e.code


# ---------- projects (shown as "reviews" in the UI) ----------
STATES = {"active", "onhold", "archived"}


def apply_project_fields(p, body):
    if "name" in body:
        p["name"] = text_of(body, "name", 120, True)
    for key, limit in (("description", 500), ("client", 80), ("folder", 80)):
        if key in body:
            p[key] = text_of(body, key, limit)
    if "due" in body:
        due = text_of(body, "due", 10)
        p["due"] = due if re.fullmatch(r"\d{4}-\d{2}-\d{2}", due) else ""
    if "state" in body:
        if body["state"] not in STATES:
            abort(400, "Bad status")
        p["state"] = body["state"]
    if "members" in body:
        if not isinstance(body["members"], list):
            abort(400, "Bad members")
        names = [str(m).strip()[:60] for m in body["members"]]
        p["members"] = list(dict.fromkeys(n for n in names if n))[:50]
    if "labels" in body:
        if not isinstance(body["labels"], list):
            abort(400, "Bad labels")
        names = [str(m).strip()[:30] for m in body["labels"]]
        p["labels"] = list(dict.fromkeys(n for n in names if n))[:20]
    if "trashed" in body:
        if body["trashed"]:
            p["trashed"] = time.time()
        else:
            p.pop("trashed", None)
    for key in ("description", "due"):
        p.setdefault(key, "")


@app.patch("/api/projects/<pid>")
def project_patch(pid):
    body = request.get_json(force=True, silent=True) or {}
    with lock:
        db = load()
        p = find(db["projects"], pid)
        apply_project_fields(p, body)
        save(db)
        return jsonify(project_out(db, p))
@app.get("/api/projects")
def projects_list():
    with lock:
        db = load()
        return jsonify([project_out(db, p) for p in sorted(db["projects"], key=lambda p: -p["created"])])


@app.post("/api/projects")
def projects_create():
    body = request.get_json(force=True, silent=True) or {}
    p = {"id": new_id(), "owner": text_of(body, "owner", 60), "created": time.time()}
    body.setdefault("name", "")
    apply_project_fields(p, body)
    with lock:
        db = load()
        db["projects"].append(p)
        save(db)
        return jsonify(project_out(db, p))


@app.get("/api/projects/<pid>")
def project_get(pid):
    with lock:
        db = load()
        p = find(db["projects"], pid)
        items = [item_summary(i) for i in db["items"] if i["projectId"] == pid]
        return jsonify(project=project_out(db, p), items=sorted(items, key=lambda i: -i["created"]))


@app.delete("/api/projects/<pid>")
def project_delete(pid):
    with lock:
        db = load()
        p = find(db["projects"], pid)
        remove_files(db, [i for i in db["items"] if i["projectId"] == pid])
        db["items"] = [i for i in db["items"] if i["projectId"] != pid]
        db["projects"].remove(p)
        save(db)
    return jsonify(ok=True)


@app.post("/api/projects/<pid>/copy")
def project_copy(pid):
    """Duplicate a review: same details and files (latest version only), no comments, no client links."""
    body = request.get_json(force=True, silent=True) or {}
    with lock:
        db = load()
        src = find(db["projects"], pid)
        p = {k: v for k, v in src.items() if k not in ("id", "shares", "trashed", "created", "owner")}
        p.update(id=new_id(), created=time.time(), owner=text_of(body, "owner", 60) or src.get("owner", ""),
                 name=("Copy of " + src["name"])[:120], state="active")
        db["projects"].append(p)
        now = time.time()
        for it in [i for i in db["items"] if i["projectId"] == pid]:
            last = it["versions"][-1]
            db["items"].append({
                "id": new_id(), "projectId": p["id"], "name": it["name"], "kind": it["kind"],
                "status": "pending", "created": it["created"], "comments": [],
                "versions": [dict(last, n=1, uploaded=now)],
            })
        save(db)
        return jsonify(project_out(db, p))


@app.get("/api/projects/<pid>/report.csv")
def project_report(pid):
    """All comments of a review as a spreadsheet (opens in Excel)."""
    with lock:
        db = load()
        p = find(db["projects"], pid)
        items = sorted((i for i in db["items"] if i["projectId"] == pid), key=lambda i: i["created"])
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["Review", "File", "File status", "Version", "No.", "Author", "From client", "Comment",
                "Video time (s)", "Markup", "State", "Posted", "Replies"])
    for it in items:
        for v in it["versions"]:
            for n, c in enumerate([c for c in it["comments"] if c["version"] == v["n"]], 1):
                shape = c.get("shape")
                replies = " | ".join(f"{r['author']}: {r['text']}" for r in c["replies"])
                w.writerow([
                    p["name"], it["name"], STATUS_LABEL[it["status"]], v["n"], n, c["author"],
                    "Yes" if c.get("client") else "", c["text"],
                    "" if c.get("t") is None else round(c["t"], 1),
                    (shape or {}).get("type", "") if shape else "", "Resolved" if c["resolved"] else "Open",
                    time.strftime("%Y-%m-%d %H:%M", time.localtime(c["created"])), replies,
                ])
    name = re.sub(r"[^\w\- ]+", "", p["name"]).strip() or "review"
    return Response("﻿" + buf.getvalue(), mimetype="text/csv",
                    headers={"Content-Disposition": f'attachment; filename="{name} - comments.csv"'})


# ---------- client share links ----------
PERMS = ["view", "comment", "approve"]


def share_live(s):
    return not s.get("expires") or s["expires"] > time.time()


def share_out(s):
    return {k: s.get(k) for k in ("id", "token", "label", "perm", "created", "by", "expires", "opened")}


@app.get("/api/projects/<pid>/shares")
def shares_list(pid):
    with lock:
        p = find(load()["projects"], pid)
        return jsonify([share_out(s) for s in p.get("shares", [])])


@app.post("/api/projects/<pid>/shares")
def shares_create(pid):
    body = request.get_json(force=True, silent=True) or {}
    perm = body.get("perm") if body.get("perm") in PERMS else "comment"
    try:
        days = max(0, min(365, int(body.get("days") or 0)))
    except (TypeError, ValueError):
        days = 0
    s = {"id": new_id(), "token": secrets.token_urlsafe(18), "label": text_of(body, "label", 80),
         "perm": perm, "created": time.time(), "by": text_of(body, "by", 60),
         "expires": time.time() + days * 86400 if days else None}
    with lock:
        db = load()
        p = find(db["projects"], pid)
        p.setdefault("shares", []).append(s)
        save(db)
    return jsonify(share_out(s))


@app.delete("/api/projects/<pid>/shares/<sid>")
def shares_delete(pid, sid):
    with lock:
        db = load()
        p = find(db["projects"], pid)
        p["shares"] = [s for s in p.get("shares", []) if s["id"] != sid]
        save(db)
    return jsonify(ok=True)


def share_ctx(db, token):
    """The review and link a client token opens. Removed, expired and trashed links do not work."""
    if re.fullmatch(r"[\w-]{16,64}", token):
        for p in db["projects"]:
            if p.get("trashed"):
                continue
            for s in p.get("shares", []):
                if secrets.compare_digest(s["token"], token) and share_live(s):
                    return p, s
    abort(404, "This link has expired or was removed. Ask RDS for a new one.")


def share_item(db, p, iid):
    it = find(db["items"], iid)
    if it["projectId"] != p["id"]:
        abort(404, "Not found")
    return it


def need(s, perm):
    if PERMS.index(s["perm"]) < PERMS.index(perm):
        abort(403, "This link does not allow that.")


@app.get("/api/s/<token>")
def share_project(token):
    with lock:
        db = load()
        p, s = share_ctx(db, token)
        s["opened"] = time.time()
        save(db)
        items = [item_summary(i) for i in db["items"] if i["projectId"] == p["id"]]
        proj = {k: p.get(k, "") for k in ("id", "name", "description", "client", "due")}
        return jsonify(project=proj, items=sorted(items, key=lambda i: -i["created"]), perm=s["perm"])


@app.get("/api/s/<token>/items/<iid>")
def share_item_get(token, iid):
    with lock:
        db = load()
        p, s = share_ctx(db, token)
        return jsonify(dict(item_out(share_item(db, p, iid)), perm=s["perm"]))


@app.patch("/api/s/<token>/items/<iid>")
def share_item_status(token, iid):
    body = request.get_json(force=True, silent=True) or {}
    with lock:
        db = load()
        p, s = share_ctx(db, token)
        need(s, "approve")
        it = share_item(db, p, iid)
        set_status(it, body)
        save(db)
        return jsonify(dict(item_out(it), perm=s["perm"]))


@app.post("/api/s/<token>/items/<iid>/comments")
def share_comment_add(token, iid):
    body = request.get_json(force=True, silent=True) or {}
    with lock:
        db = load()
        p, s = share_ctx(db, token)
        need(s, "comment")
        it = share_item(db, p, iid)
        add_comment(it, body, client=True)
        save(db)
        return jsonify(dict(item_out(it), perm=s["perm"]))


@app.post("/api/s/<token>/items/<iid>/comments/<cid>/replies")
def share_reply_add(token, iid, cid):
    body = request.get_json(force=True, silent=True) or {}
    with lock:
        db = load()
        p, s = share_ctx(db, token)
        need(s, "comment")
        it = share_item(db, p, iid)
        add_reply(it, cid, body, client=True)
        save(db)
        return jsonify(dict(item_out(it), perm=s["perm"]))


# ---------- items ----------
@app.post("/api/projects/<pid>/items")
def items_upload(pid):
    by = text_of(request.form, "by", 60)
    added, skipped = [], []
    with lock:
        db = load()
        find(db["projects"], pid)
        for f in request.files.getlist("files"):
            st = store_file(f)
            if not st:
                skipped.append(f.filename)
                continue
            it = {
                "id": new_id(), "projectId": pid, "name": st["origName"], "kind": st["kind"],
                "status": "pending", "created": time.time(), "comments": [],
                "versions": [{"n": 1, "file": st["file"], "origName": st["origName"],
                              "uploaded": time.time(), "by": by}],
            }
            db["items"].append(it)
            added.append(item_summary(it))
        save(db)
    return jsonify(added=added, skipped=skipped)


@app.get("/api/items/<iid>")
def item_get(iid):
    with lock:
        return jsonify(item_out(find(load()["items"], iid)))


@app.patch("/api/items/<iid>")
def item_patch(iid):
    body = request.get_json(force=True, silent=True) or {}
    with lock:
        db = load()
        it = find(db["items"], iid)
        if "status" in body:
            set_status(it, body)
        if "name" in body:
            it["name"] = text_of(body, "name", 200, True)
        save(db)
        return jsonify(item_out(it))


@app.delete("/api/items/<iid>")
def item_delete(iid):
    with lock:
        db = load()
        it = find(db["items"], iid)
        remove_files(db, [it])
        db["items"].remove(it)
        save(db)
    return jsonify(ok=True)


@app.post("/api/items/<iid>/versions")
def version_upload(iid):
    files = request.files.getlist("files")
    if not files:
        abort(400, "No file")
    with lock:
        db = load()
        it = find(db["items"], iid)
        st = store_file(files[0])
        if not st or st["kind"] != it["kind"]:
            if st:
                (UPLOADS / st["file"]).unlink(missing_ok=True)
            abort(400, f"New version must be the same type of file ({it['kind']})")
        it["versions"].append({"n": len(it["versions"]) + 1, "file": st["file"], "origName": st["origName"],
                               "uploaded": time.time(), "by": text_of(request.form, "by", 60)})
        it["status"] = "pending"
        save(db)
        return jsonify(item_out(it))


# ---------- comments ----------
def set_status(it, body):
    if body.get("status") not in STATUSES:
        abort(400, "Bad status")
    it["status"] = body["status"]
    it["statusBy"] = text_of(body, "by", 60)


def add_comment(it, body, client=False):
    color = body.get("color") if re.fullmatch(r"#[0-9a-fA-F]{6}", str(body.get("color"))) else "#f5a524"
    t = body.get("t")
    version = body.get("version")
    if not isinstance(version, int) or not 1 <= version <= len(it["versions"]):
        abort(400, "Bad version")
    c = {
        "id": new_id(), "version": version, "author": text_of(body, "author", 60) or "Anonymous",
        "text": text_of(body, "text", 5000, True), "created": time.time(), "resolved": False,
        "t": max(0.0, float(t)) if isinstance(t, (int, float)) else None,
        "shape": clean_shape(body.get("shape")), "color": color, "replies": [],
    }
    if client:
        c["client"] = True
    it["comments"].append(c)


def add_reply(it, cid, body, client=False):
    r = {"id": new_id(), "author": text_of(body, "author", 60) or "Anonymous",
         "text": text_of(body, "text", 5000, True), "created": time.time()}
    if client:
        r["client"] = True
    find(it["comments"], cid)["replies"].append(r)


@app.post("/api/items/<iid>/comments")
def comment_add(iid):
    body = request.get_json(force=True, silent=True) or {}
    with lock:
        db = load()
        it = find(db["items"], iid)
        add_comment(it, body)
        save(db)
        return jsonify(item_out(it))


@app.patch("/api/items/<iid>/comments/<cid>")
def comment_patch(iid, cid):
    body = request.get_json(force=True, silent=True) or {}
    with lock:
        db = load()
        it = find(db["items"], iid)
        c = find(it["comments"], cid)
        if "resolved" in body:
            c["resolved"] = bool(body["resolved"])
        save(db)
        return jsonify(item_out(it))


@app.delete("/api/items/<iid>/comments/<cid>")
def comment_delete(iid, cid):
    with lock:
        db = load()
        it = find(db["items"], iid)
        it["comments"].remove(find(it["comments"], cid))
        save(db)
        return jsonify(item_out(it))


@app.post("/api/items/<iid>/comments/<cid>/replies")
def reply_add(iid, cid):
    body = request.get_json(force=True, silent=True) or {}
    with lock:
        db = load()
        it = find(db["items"], iid)
        add_reply(it, cid, body)
        save(db)
        return jsonify(item_out(it))


if __name__ == "__main__":
    # Set REVIEW_HOST=0.0.0.0 to let teammates on the office network connect.
    app.run(host=os.environ.get("REVIEW_HOST", "127.0.0.1"),
            port=int(os.environ.get("REVIEW_PORT", "5000")), threaded=True)





