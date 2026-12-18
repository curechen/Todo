#!/usr/bin/env python3
"""小陈待办同步服务端到端冒烟测试（无第三方依赖）。

用法: python3 server/smoke_test.py [base_url]
覆盖: 注册/登录/锁定/刷新旋转/登出、push/pull/snapshot、
      幂等、revision 冲突、删除vs完成合并、垃圾箱改名/恢复、
      类型重名/成环校验、账户隔离。
"""
import json
import sys
import time
import urllib.error
import urllib.request
import uuid

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8080"
PASSED = 0
FAILED = 0


def check(name, cond, detail=""):
    global PASSED, FAILED
    if cond:
        PASSED += 1
        print(f"  PASS  {name}")
    else:
        FAILED += 1
        print(f"  FAIL  {name}  {detail}")


def req(method, path, body=None, token=None, expect=None):
    url = BASE + path
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(url, data=data, method=method)
    r.add_header("Content-Type", "application/json")
    if token:
        r.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(r, timeout=30) as resp:
            raw = resp.read()
            return resp.status, json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw) if raw else None
        except json.JSONDecodeError:
            return e.code, {"raw": raw.decode(errors="replace")}


def hlc(ms, counter, dev):
    return f"{ms:016d}-{counter:04d}-{dev}"


def op(entity, entity_id, kind, base, payload, content=None, completed=None,
       deleted=None, batch=None, op_id=None):
    return {
        "opId": op_id or str(uuid.uuid4()),
        "entity": entity,
        "entityId": entity_id,
        "op": kind,
        "baseRevision": base,
        "contentHlc": content,
        "completedHlc": completed,
        "deletedHlc": deleted,
        "payload": payload,
        "deleteBatchId": batch,
    }


def push(token, device, ops):
    return req("POST", "/sync/push", {"deviceId": device, "ops": ops}, token)


def main():
    suffix = uuid.uuid4().hex[:8]
    username = f"smoke_{suffix}"
    password = "smoke-pass-123"
    dev_a = str(uuid.uuid4())
    dev_b = str(uuid.uuid4())
    now = int(time.time() * 1000)

    print("== 健康检查 ==")
    status, body = req("GET", "/actuator/health")
    check("health UP", status == 200 and body.get("status") == "UP", str(body))

    print("== 注册 / 登录 ==")
    status, reg = req("POST", "/auth/register",
                      {"username": username, "password": password})
    check("register 201", status == 201 and reg.get("accessToken"), str(reg))
    token = reg["accessToken"]
    refresh = reg["refreshToken"]
    user_id = reg["userId"]

    status, dup = req("POST", "/auth/register",
                      {"username": username, "password": password})
    check("重复注册 409", status == 409, str(dup))

    status, bad = req("POST", "/auth/login",
                      {"username": username, "password": "wrong-pass-1"})
    check("错误密码 401", status == 401, str(bad))

    status, login = req("POST", "/auth/login",
                        {"username": username, "password": password,
                         "deviceId": dev_a, "deviceName": "Smoke A"})
    check("login 200", status == 200 and login.get("accessToken"), str(login))
    token = login["accessToken"]
    refresh = login["refreshToken"]

    status, _ = req("GET", "/sync/changes?after_seq=0")
    check("未登录 401", status == 401)

    print("== 账户初始化 pull ==")
    status, changes = req("GET", "/sync/changes?after_seq=0", token=token)
    check("pull 200", status == 200, str(changes))
    items = changes["changes"]
    check("预置 7 条变更", len(items) == 7, f"got {len(items)}")
    types = [c for c in items if c["entity"] == "type"]
    settings = [c for c in items if c["entity"] == "setting"]
    check("4 类型 + 3 设置", len(types) == 4 and len(settings) == 3)
    check("nextSeq=7", changes["nextSeq"] == 7, str(changes["nextSeq"]))
    seq = changes["nextSeq"]

    print("== 新建 todo + 幂等 ==")
    todo_id = str(uuid.uuid4())
    payload = {"name": "冒烟待办", "typeId": "preset-company", "priority": 2,
               "dueAt": now + 3600_000, "detail": "hello", "createdAt": now}
    create_op = op("todo", todo_id, "upsert", 0, payload,
                   content=hlc(now, 1, "deviceA0"))
    status, res = push(token, dev_a, [create_op])
    check("create applied rev1", status == 200
          and res["results"][0]["status"] == "applied"
          and res["results"][0]["revision"] == 1, str(res))
    seq_after_create = res["latestSeq"]
    check("latestSeq=8", seq_after_create == 8, str(seq_after_create))

    status, res2 = push(token, dev_a, [create_op])
    check("重复 op 幂等", res2["results"][0]["status"] == "applied"
          and res2["latestSeq"] == seq_after_create, str(res2))

    status, changes = req("GET", f"/sync/changes?after_seq={seq}", token=token)
    check("增量含 todo", len(changes["changes"]) == 1
          and changes["changes"][0]["entityId"] == todo_id, str(changes))
    seq = changes["nextSeq"]

    print("== 删除 vs 完成（核心合并语义） ==")
    # 设备 B 完成（base=1）
    complete_payload = dict(payload, completedAt=now + 1000)
    status, res = push(token, dev_b, [
        op("todo", todo_id, "upsert", 1, complete_payload,
           content=hlc(now, 1, "deviceA0"), completed=hlc(now + 1000, 1, "deviceB0"))])
    check("B 完成 applied rev2", res["results"][0]["status"] == "applied"
          and res["results"][0]["revision"] == 2, str(res))

    # 设备 A 用过期 base=1 删除 → conflict，返回服务端当前行
    status, res = push(token, dev_a, [
        op("todo", todo_id, "delete", 1, dict(payload, deletedAt=now + 2000),
           deleted=hlc(now + 2000, 1, "deviceA0"))])
    r0 = res["results"][0]
    check("A 过期删除 conflict", r0["status"] == "conflict"
          and r0["current"]["revision"] == 2
          and r0["current"]["completedAt"] == now + 1000, str(r0))

    # A 用 base=2 重试删除 → applied；completedAt 必须保留
    status, res = push(token, dev_a, [
        op("todo", todo_id, "delete", 2, dict(payload, deletedAt=now + 2000),
           deleted=hlc(now + 2000, 1, "deviceA0"))])
    check("A 删除 applied rev3", res["results"][0]["status"] == "applied"
          and res["results"][0]["revision"] == 3, str(res))
    seq = res["latestSeq"]

    status, changes = req("GET", f"/sync/changes?after_seq={seq - 1}", token=token)
    delete_change = changes["changes"][-1]
    p = delete_change["payload"]
    check("delete 变更保留 completedAt", delete_change["op"] == "delete"
          and p["deletedAt"] == now + 2000
          and p["completedAt"] == now + 1000, str(p))
    check("垃圾箱改名含分隔符", "\u001f" in p["name"], p["name"])

    # 恢复 → deletedAt 清空，completedAt 保留，名字还原
    status, res = push(token, dev_a, [
        op("todo", todo_id, "restore", 3, payload,
           content=hlc(now, 1, "deviceA0"), deleted=hlc(now + 3000, 1, "deviceA0"))])
    check("restore applied rev4", res["results"][0]["status"] == "applied"
          and res["results"][0]["revision"] == 4, str(res))
    status, snap = req("GET", "/sync/snapshot?entity=todo", token=token)
    row = next((r for r in snap["rows"] if r["id"] == todo_id), None)
    check("恢复后 completedAt 保留", row and row["deletedAt"] is None
          and row["completedAt"] == now + 1000
          and row["name"] == "冒烟待办", str(row))
    seq = res["latestSeq"]

    print("== 类型：重名 / 成环 / 删除恢复 ==")
    status, res = push(token, dev_a, [
        op("type", "preset-company", "upsert", 1,
           {"parentId": None, "name": "公司", "icon": "briefcase", "sortOrder": 0},
           content=hlc(now + 4000, 1, "deviceA0"))])
    # preset-company 当前 rev=1，改名相同值也会 bump；这里验证重名冲突用新类型
    child_id = str(uuid.uuid4())
    status, res = push(token, dev_a, [
        op("type", child_id, "upsert", 0,
           {"parentId": None, "name": "公司", "icon": "folder", "sortOrder": 5},
           content=hlc(now + 4100, 1, "deviceA0"))])
    check("同级重名 name_conflict", res["results"][0]["status"] == "error"
          and res["results"][0]["code"] == "name_conflict", str(res))

    status, res = push(token, dev_a, [
        op("type", child_id, "upsert", 0,
           {"parentId": child_id, "name": "自环类型", "icon": "folder", "sortOrder": 5},
           content=hlc(now + 4200, 1, "deviceA0"))])
    check("自环 invalid_parent", res["results"][0]["code"] == "invalid_parent", str(res))

    status, res = push(token, dev_a, [
        op("type", child_id, "upsert", 0,
           {"parentId": "preset-company", "name": "冒烟子类型", "icon": "folder", "sortOrder": 5},
           content=hlc(now + 4300, 1, "deviceA0"))])
    check("子类型创建 applied", res["results"][0]["status"] == "applied", str(res))
    child_rev = res["results"][0]["revision"]

    status, res = push(token, dev_a, [
        op("type", child_id, "delete", child_rev,
           {"deletedAt": now + 5000}, deleted=hlc(now + 5000, 1, "deviceA0"),
           batch=str(uuid.uuid4()))])
    check("类型删除 applied", res["results"][0]["status"] == "applied", str(res))

    # 删除后同名可立即新建（垃圾箱改名生效）
    status, res = push(token, dev_a, [
        op("type", str(uuid.uuid4()), "upsert", 0,
           {"parentId": "preset-company", "name": "冒烟子类型", "icon": "folder", "sortOrder": 6},
           content=hlc(now + 5100, 1, "deviceA0"))])
    check("垃圾箱不挡同名新建", res["results"][0]["status"] == "applied", str(res))

    print("== 设置同步 ==")
    status, res = push(token, dev_a, [
        op("setting", "sort_mode", "upsert", 1, {"value": "due_asc"},
           content=hlc(now + 6000, 1, "deviceA0"))])
    check("setting applied rev2", res["results"][0]["status"] == "applied"
          and res["results"][0]["revision"] == 2, str(res))
    status, res = push(token, dev_a, [
        op("setting", "notification_prompted", "upsert", 0, {"value": "true"},
           content=hlc(now + 6100, 1, "deviceA0"))])
    check("设备级设置拒绝 400", status == 400, str(res))

    print("== purge 永久删除 ==")
    purge_todo = str(uuid.uuid4())
    status, res = push(token, dev_a, [
        op("todo", purge_todo, "upsert", 0,
           {"name": "待 purge", "typeId": "preset-company", "priority": 3,
            "dueAt": None, "detail": "", "createdAt": now, "completedAt": None},
           content=hlc(now + 6200, 1, "deviceA0"))])
    purge_rev = res["results"][0]["revision"]
    check("purge 前新建 todo", res["results"][0]["status"] == "applied", str(res))
    status, res = push(token, dev_a, [
        op("todo", purge_todo, "delete", purge_rev,
           {"deletedAt": now + 6300}, deleted=hlc(now + 6300, 1, "deviceA0"))])
    purge_rev = res["results"][0]["revision"]
    check("purge 前软删除 todo", res["results"][0]["status"] == "applied", str(res))
    status, res = push(token, dev_a, [
        op("todo", purge_todo, "purge", purge_rev,
           {"deletedAt": now + 6300}, deleted=hlc(now + 6300, 1, "deviceA0"))])
    check("todo purge applied", res["results"][0]["status"] == "applied"
          and res["results"][0]["revision"] == purge_rev + 1, str(res))
    status, snap = req("GET", "/sync/snapshot?entity=todo", token=token)
    check("purge 后快照无此 todo", all(r["id"] != purge_todo for r in snap["rows"]), str(snap))
    status, changes = req("GET",
                          f"/sync/changes?after_seq={res['latestSeq'] - 1}&limit=10",
                          token=token)
    check("purge 写入 change log", any(c["op"] == "purge" and c["entityId"] == purge_todo
                                     for c in changes["changes"]), str(changes))

    purge_type = str(uuid.uuid4())
    purge_child = str(uuid.uuid4())
    status, res = push(token, dev_a, [
        op("type", purge_type, "upsert", 0,
           {"parentId": None, "name": f"purge-{suffix}", "icon": "folder", "sortOrder": 20},
           content=hlc(now + 6400, 1, "deviceA0"))])
    purge_type_rev = res["results"][0]["revision"]
    status, res = push(token, dev_a, [
        op("type", purge_child, "upsert", 0,
           {"parentId": purge_type, "name": f"purge-child-{suffix}", "icon": "folder",
            "sortOrder": 0},
           content=hlc(now + 6450, 1, "deviceA0"))])
    purge_child_rev = res["results"][0]["revision"]
    status, res = push(token, dev_a, [
        op("type", purge_type, "delete", purge_type_rev,
           {"deletedAt": now + 6500}, deleted=hlc(now + 6500, 1, "deviceA0")),
        op("type", purge_child, "delete", purge_child_rev,
           {"deletedAt": now + 6500}, deleted=hlc(now + 6500, 1, "deviceA0"))])
    purge_type_rev = res["results"][0]["revision"]
    purge_child_rev = res["results"][1]["revision"]
    check("purge 前软删除类型子树", res["results"][0]["status"] == "applied"
          and res["results"][1]["status"] == "applied", str(res))
    status, res = push(token, dev_a, [
        op("type", purge_type, "purge", purge_type_rev,
           {"deletedAt": now + 6500}, deleted=hlc(now + 6500, 1, "deviceA0"))])
    check("父类型仍有子类型时拒绝 purge", res["results"][0]["status"] == "error"
          and res["results"][0]["code"] == "has_children", str(res))
    status, res = push(token, dev_a, [
        op("type", purge_child, "purge", purge_child_rev,
           {"deletedAt": now + 6500}, deleted=hlc(now + 6500, 1, "deviceA0"))])
    check("子类型 purge applied", res["results"][0]["status"] == "applied", str(res))
    status, res = push(token, dev_a, [
        op("type", purge_type, "purge", purge_type_rev,
           {"deletedAt": now + 6500}, deleted=hlc(now + 6500, 1, "deviceA0"))])
    check("父类型 purge applied", res["results"][0]["status"] == "applied", str(res))
    status, snap = req("GET", "/sync/snapshot?entity=type", token=token)
    check("purge 后快照无这两个类型",
          all(r["id"] not in (purge_type, purge_child) for r in snap["rows"]), str(snap))

    print("== refresh 旋转 / 重用检测 / 登出 ==")
    status, refreshed = req("POST", "/auth/refresh", {"refreshToken": refresh})
    check("refresh 200", status == 200 and refreshed.get("accessToken"), str(refreshed))
    new_refresh = refreshed["refreshToken"]
    status, reuse = req("POST", "/auth/refresh", {"refreshToken": refresh})
    check("旧 refresh 重用 401", status == 401, str(reuse))
    status, reuse2 = req("POST", "/auth/refresh", {"refreshToken": new_refresh})
    check("重用后新 token 也吊销", status == 401, str(reuse2))

    status, login2 = req("POST", "/auth/login",
                         {"username": username, "password": password, "deviceId": dev_a})
    token2 = login2["accessToken"]
    refresh2 = login2["refreshToken"]
    status, _ = req("POST", "/auth/logout", {"refreshToken": refresh2})
    check("logout 204", status == 204)
    status, after_logout = req("POST", "/auth/refresh", {"refreshToken": refresh2})
    check("登出后 refresh 401", status == 401)

    print("== 登录失败锁定 ==")
    lock_user = f"lock_{suffix}"
    req("POST", "/auth/register", {"username": lock_user, "password": password})
    for i in range(5):
        req("POST", "/auth/login", {"username": lock_user, "password": "bad-pass-xx"})
    status, locked = req("POST", "/auth/login",
                         {"username": lock_user, "password": password})
    check("5 次失败后锁定 423", status == 423, str(locked))

    print("== 账户隔离 ==")
    other = f"other_{suffix}"
    status, reg_b = req("POST", "/auth/register",
                        {"username": other, "password": password})
    token_b = reg_b["accessToken"]
    status, changes_b = req("GET", "/sync/changes?after_seq=0", token=token_b)
    check("B 只看到自己的预置", len(changes_b["changes"]) == 7
          and all(c["payload"].get("name") != "冒烟待办" for c in changes_b["changes"]),
          str(changes_b))
    status, snap_b = req("GET", "/sync/snapshot?entity=todo", token=token_b)
    check("B 看不到 A 的 todo", len(snap_b["rows"]) == 0, str(snap_b))
    # B 尝试用 A 的 todo id + 正确 base 读取：B 空间不存在 → conflict(current=null)
    status, res = push(token_b, dev_b, [
        op("todo", todo_id, "upsert", 4, payload, content=hlc(now + 7000, 1, "deviceB0"))])
    check("B 无法基于 A 的版本写入", res["results"][0]["status"] == "conflict"
          and res["results"][0]["current"] is None, str(res))

    print("== snapshot 分页 ==")
    status, snap = req("GET", "/sync/snapshot?entity=type&limit=2", token=token)
    check("keyset 分页 hasMore", status == 200 and len(snap["rows"]) == 2
          and snap["done"] is False and snap["nextCursor"], str(snap))
    status, snap2 = req("GET",
                        f"/sync/snapshot?entity=type&limit=2&after_id={snap['nextCursor']}",
                        token=token)
    check("翻页不重复", not ({r["id"] for r in snap["rows"]} & {r["id"] for r in snap2["rows"]}),
          str(snap2))

    print()
    print(f"结果: {PASSED} passed, {FAILED} failed")
    sys.exit(1 if FAILED else 0)


if __name__ == "__main__":
    main()
