import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { createCredentialRateLimiters } from "../middleware/authRateLimiters.js";
import { validate } from "../middleware/validateMiddleware.js";
import { loginSchema, registerSchema } from "../validators/authValidator.js";

async function withServer(t, run, { trustedProxy = false } = {}) {
  const app = express();
  app.set("trust proxy", trustedProxy);
  app.use(express.json());
  const limits = createCredentialRateLimiters();
  let loginCalls = 0;
  let registerCalls = 0;

  // Exercise the actual production validators and limiters. Mock only the
  // controller response; do not create accounts, hit MongoDB, or use bcrypt.
  app.post("/login", validate(loginSchema), ...limits.login, (req, res) => {
    loginCalls++;
    return res.status(req.body.password === "valid-password" ? 200 : 401).json({ success: req.body.password === "valid-password" });
  });
  app.post("/register", validate(registerSchema), ...limits.register, (_req, res) => {
    registerCalls++;
    return res.status(201).json({ success: true });
  });

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;

  async function post(path, email, { password = "wrong-password", forwardedFor } = {}) {
    const body = path === "/register"
      ? { name: "Test Customer", email, phone: "", password, role: "customer" }
      : { email, password };
    const response = await fetch(origin + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(forwardedFor ? { "X-Forwarded-For": forwardedFor } : {}),
      },
      body: JSON.stringify(body),
    });
    const json = await response.json();
    return { status: response.status, retry: response.headers.get("Retry-After"), json };
  }

  await run(post, () => ({ loginCalls, registerCalls }));
}

test("failed sign-ins for one email do not block different emails or registration on the same IP", async (t) => {
  await withServer(t, async (post, counts) => {
    for (let index = 0; index < 10; index++) {
      assert.equal((await post("/login", "friend@example.test")).status, 401);
    }
    for (let index = 0; index < 20; index++) {
      const blocked = await post("/login", " FRIEND@EXAMPLE.TEST ");
      assert.equal(blocked.status, 429);
      assert.equal(blocked.json.code, "AUTH_RATE_LIMITED");
      assert.ok(Number(blocked.retry) > 0);
    }
    assert.equal(counts().loginCalls, 10);
    assert.equal((await post("/login", "another@example.test", { password: "valid-password" })).status, 200);
    assert.equal((await post("/register", "new@example.test")).status, 201);
  });
});

test("repeated signup for one email does not block signup for a different email or sign-in", async (t) => {
  await withServer(t, async (post, counts) => {
    for (let index = 0; index < 5; index++) {
      assert.equal((await post("/register", "friend@example.test")).status, 201);
    }
    for (let index = 0; index < 70; index++) {
      assert.equal((await post("/register", " FRIEND@EXAMPLE.TEST ")).status, 429);
    }
    assert.equal(counts().registerCalls, 5);
    assert.equal((await post("/register", "new@example.test")).status, 201);
    assert.equal((await post("/login", "friend@example.test", { password: "valid-password" })).status, 200);
  });
});

test("successful sign-ins do not consume the failed-password budget", async (t) => {
  await withServer(t, async (post) => {
    for (let index = 0; index < 15; index++) {
      assert.equal((await post("/login", "user@example.test", { password: "valid-password" })).status, 200);
    }
    for (let index = 0; index < 10; index++) {
      assert.equal((await post("/login", "user@example.test")).status, 401);
    }
    assert.equal((await post("/login", "user@example.test")).status, 429);
  });
});

test("network ceilings still block attempts that rotate email addresses without blocking the other endpoint", async (t) => {
  await withServer(t, async (post, counts) => {
    for (let index = 0; index < 60; index++) {
      assert.equal((await post("/register", `register${index}@example.test`)).status, 201);
    }
    assert.equal((await post("/register", "new@example.test")).status, 429);
    assert.equal(counts().registerCalls, 60);

    for (let index = 0; index < 100; index++) {
      assert.equal((await post("/login", `login${index}@example.test`)).status, 401);
    }
    assert.equal((await post("/login", "new@example.test")).status, 429);
    assert.equal(counts().loginCalls, 100);
  });
});

test("one trusted proxy hop ignores a spoofed leftmost IP and keeps distinct clients separate", async (t) => {
  await withServer(t, async (post) => {
    for (let index = 0; index < 10; index++) {
      assert.equal((await post("/login", "same@example.test", {
        forwardedFor: `192.0.2.${index + 1}, 198.51.100.10`,
      })).status, 401);
    }
    assert.equal((await post("/login", "same@example.test", { forwardedFor: "203.0.113.99, 198.51.100.10" })).status, 429);
    assert.equal((await post("/login", "same@example.test", { forwardedFor: "198.51.100.11" })).status, 401);
  }, { trustedProxy: 1 });
});

test("the additional account limit blocks distributed password guessing across networks", async (t) => {
  await withServer(t, async (post) => {
    for (let index = 0; index < 30; index++) {
      assert.equal((await post("/login", "same@example.test", { forwardedFor: `198.51.100.${index + 1}` })).status, 401);
    }
    assert.equal((await post("/login", "same@example.test", { forwardedFor: "198.51.100.100" })).status, 429);
    assert.equal((await post("/login", "different@example.test", { forwardedFor: "198.51.100.100", password: "valid-password" })).status, 200);
  }, { trustedProxy: 1 });
});

test("malformed email never reaches the credential middleware or controller", async (t) => {
  await withServer(t, async (post, counts) => {
    assert.equal((await post("/login", "invalid-email")).status, 400);
    assert.equal((await post("/register", "invalid-email")).status, 400);
    assert.deepEqual(counts(), { loginCalls: 0, registerCalls: 0 });
  });
});
