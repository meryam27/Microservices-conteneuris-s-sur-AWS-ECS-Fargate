const { span, close } = require("./trace");
const http = require("node:http");
const { randomUUID, timingSafeEqual, createHash } = require("node:crypto");
const { createClient } = require("redis");
const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const {
  DynamoDBDocumentClient,
  PutCommand,
  GetCommand,
} = require("@aws-sdk/lib-dynamodb");
const {
  SERVICE,
  PORT = 8080,
  DEMO_PASSWORD,
  INTERNAL_KEY,
  REDIS_HOST,
  REDIS_PASSWORD,
  TABLE,
} = process.env;
const mono = SERVICE === "mono";
const owns = (name) => mono || SERVICE === name;
if (
  !INTERNAL_KEY ||
  !["auth", "orders", "notifications", "mono"].includes(SERVICE)
)
  throw Error("Configuration");
const hash = (s) => createHash("sha256").update(String(s)).digest();
const same = (a, b) =>
  !!b && typeof a === "string" && timingSafeEqual(hash(a), hash(b));
const redis =
  ["orders", "notifications"].includes(SERVICE) && TABLE
    ? null
    : createClient({
        socket: {
          host: REDIS_HOST || "localhost",
          port: Number(process.env.REDIS_PORT || 6379),
          tls: !!REDIS_PASSWORD,
        },
        password: REDIS_PASSWORD,
        disableOfflineQueue: true,
      });
redis?.on("error", () => console.error("redis unavailable"));
const db = TABLE && DynamoDBDocumentClient.from(new DynamoDBClient({}));
async function put(item) {
  if (db) await db.send(new PutCommand({ TableName: TABLE, Item: item }));
  else await redis.set(item.id, JSON.stringify(item), { EX: 3600 });
}
async function get(id) {
  if (db)
    return (
      await db.send(
        new GetCommand({ TableName: TABLE, Key: { id }, ConsistentRead: true }),
      )
    ).Item;
  return JSON.parse(await redis.get(id));
}
function fail(status) {
  throw Object.assign(Error(), { status });
}
async function session(token) {
  const user = await redis.get("session:" + hash(token).toString("hex"));
  if (!user) fail(401);
  return { user };
}
async function notify({ orderId, user }) {
  if (!orderId || !user) fail(400);
  await put({
    id: (TABLE ? "" : "note:") + orderId,
    user,
    message: "Order confirmed",
  });
  return { accepted: true };
}
async function call(name, path, data) {
  if (mono) return name === "auth" ? session(data.token) : notify(data);
  const base =
    process.env[name.toUpperCase() + "_URL"] ||
    "http://" + name + ".manara.internal:8080";
  return span("POST " + name, 2, {}, async (headers) => {
    const r = await fetch(base + path, {
      method: "POST",
      headers: { ...headers, "x-internal-key": INTERNAL_KEY },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(3000),
    });
    if (!r.ok) fail(r.status === 401 ? 401 : 503);
    return r.json();
  });
}
async function route(req) {
  const path = req.url,
    post = req.method === "POST";
  if (req.method === "GET" && path === "/health") {
    if (redis && !redis.isReady) fail(503);
    return [200, { service: SERVICE }];
  }
  let raw = "";
  req.setEncoding("utf8");
  for await (const part of req) {
    raw += part;
    if (raw.length > 8192) fail(413);
  }
  let data;
  try {
    data = JSON.parse(raw || "{}");
  } catch {
    fail(400);
  }
  if (!data || typeof data !== "object") fail(400);
  if (path.startsWith("/internal/")) {
    if (!post || !same(req.headers["x-internal-key"], INTERNAL_KEY)) fail(403);
    if (owns("auth") && path === "/internal/session")
      return [200, await session(data.token)];
    if (owns("notifications") && path === "/internal/notify")
      return [200, await notify(data)];
    fail(404);
  }
  if (owns("auth") && post && path === "/api/auth/login") {
    if (data.user !== "demo" || !same(data.password, DEMO_PASSWORD)) fail(401);
    const token = randomUUID();
    await redis.set("session:" + hash(token).toString("hex"), "demo", {
      EX: 900,
    });
    return [200, { token, expiresIn: 900 }];
  }
  const match = path.match(/^\/api\/(orders|notifications)\/([0-9a-f-]{36})$/);
  const create = post && path === "/api/orders" && owns("orders");
  if (!create && !(match && owns(match[1]) && req.method === "GET")) fail(404);
  const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
  if (!token) fail(401);
  const { user } = await call("auth", "/internal/session", { token });
  if (create) {
    if (
      typeof data.sku !== "string" ||
      !/^[\w-]{1,40}$/.test(data.sku) ||
      !Number.isInteger(data.qty) ||
      data.qty < 1 ||
      data.qty > 100
    )
      fail(400);
    const item = { id: randomUUID(), sku: data.sku, qty: data.qty, user };
    await put(item);
    let notification = "confirmed";
    try {
      await call("notifications", "/internal/notify", {
        orderId: item.id,
        user,
      });
    } catch {
      notification = "unconfirmed";
      console.warn("notification unconfirmed", item.id);
    }
    return [201, { ...item, notification }];
  }
  const item = await get(
    (!TABLE && match[1] === "notifications" ? "note:" : "") + match[2],
  );
  if (!item || item.user !== user) fail(404);
  return [200, item];
}
const server = http.createServer(async (req, res) => {
  try {
    await span(
      req.method + " " + req.url.split("?")[0].replace(/[a-f0-9-]{36}/g, ":id"),
      1,
      req.headers,
      async (_, id) => {
        res.setHeader("content-type", "application/json");
        res.setHeader("cache-control", "no-store");
        res.setHeader("x-trace-id", id);
        try {
          const [status, result] = await route(req);
          res.writeHead(status).end(JSON.stringify(result));
        } catch (e) {
          res
            .writeHead(e.status || 503)
            .end(JSON.stringify({ error: e.status || 503 }));
          throw e;
        } finally {
          console.log(
            JSON.stringify({
              service: SERVICE,
              status: res.statusCode,
              trace: id,
            }),
          );
        }
      },
    );
  } catch {
    /* response already sent */
  }
});
Promise.resolve(redis?.connect()).then(() => server.listen(Number(PORT)));
process.on("SIGTERM", () =>
  server.close(async () => {
    await close();
    redis?.destroy();
    process.exit();
  }),
);
