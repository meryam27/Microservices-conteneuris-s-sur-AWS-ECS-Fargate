import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
const password = randomUUID(),
  key = randomUUID(),
  procs = {};
const urls = {
  mono: "http://127.0.0.1:18080",
  auth: "http://127.0.0.1:18081",
  orders: "http://127.0.0.1:18082",
  notifications: "http://127.0.0.1:18083",
};
const start = async (name, tableMode = false) => {
  const env = {
    ...process.env,
    SERVICE: name,
    PORT: new URL(urls[name]).port,
    DEMO_PASSWORD: password,
    INTERNAL_KEY: key,
    AUTH_URL: urls.auth,
    NOTIFICATIONS_URL: urls.notifications,
    REDIS_HOST: "127.0.0.1",
    TABLE: tableMode ? "test-table" : "",
    REDIS_PORT: tableMode ? "1" : process.env.REDIS_PORT,
    REDIS_PASSWORD: "",
  };
  const p = (procs[name] = spawn(process.execPath, ["app/server.js"], {
    env,
    stdio: ["ignore", "ignore", "inherit"],
  }));
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(urls[name] + "/health")).ok) return;
    } catch {}
    await delay(100);
  }
  throw Error("Not ready: " + name);
};
async function stop(name) {
  const p = procs[name];
  if (p && p.exitCode === null) {
    p.kill("SIGKILL");
    await once(p, "exit");
  }
  delete procs[name];
}
try {
  for (const name of ["orders", "notifications"]) {
    await start(name, true);
    console.log("READY without Redis (TABLE set)", name);
    await stop(name);
  }
  for (const mode of ["mono", "distributed"]) {
    console.log(mode);
    await Promise.all(
      (mode === "mono" ? ["mono"] : ["auth", "orders", "notifications"]).map(
        (name) => start(name),
      ),
    );
    let token = "";
    async function check(path, status, body) {
      const target =
        mode === "mono"
          ? "mono"
          : path.startsWith("/internal")
            ? "auth"
            : path.split("/")[2];
      const res = await fetch(urls[target] + path, {
        method: body ? "POST" : "GET",
        body: JSON.stringify(body),
        headers: { authorization: "Bearer " + token },
      });
      assert.equal(res.status, status, path);
      assert.equal(res.headers.get("x-trace-id").length, 32);
      console.log("PASS", path.replace(/[a-f0-9-]{36}/, ":id"), status);
      return res.json();
    }
    await check("/api/auth/login", 401, { user: "demo", password: "wrong" });
    await check("/internal/session", 403, {});
    await check("/api/orders", 401, {});
    token = (await check("/api/auth/login", 200, { user: "demo", password }))
      .token;
    if (mode !== "mono") {
      await stop("auth");
      await start("auth");
      console.log("Auth replaced");
    }
    await check("/api/orders", 400, { qty: 0 });
    const data = { sku: "INPT", qty: 2 };
    const order = await check("/api/orders", 201, data);
    assert.equal(order.notification, "confirmed");
    assert.equal((await check("/api/orders/" + order.id, 200)).qty, 2);
    assert.equal(
      (await check("/api/notifications/" + order.id, 200)).message,
      "Order confirmed",
    );
    await check("/api/orders/" + randomUUID(), 404);
    if (mode !== "mono") {
      await stop("notifications");
      const r = await check("/api/orders", 201, data);
      assert.equal(r.notification, "unconfirmed");
      await check("/api/orders/" + r.id, 200);
    }
    await Promise.all(Object.keys(procs).map(stop));
  }
  console.log("All checks passed");
} finally {
  await Promise.all(Object.keys(procs).map(stop));
}
