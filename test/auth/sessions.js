// Part of the auth suite. See auth.test.js, which starts the server and calls
// it.
//
// Hashing, signing in, sessions, CSRF, what each role may do, and share links.
//
// Everything it needs is handed to it: the suite's own check(), the server, and
// the two clients the checks are made through. Split out of one file only
// because that file had grown past a thousand lines.
module.exports = async (ctx) => {
  const { check, server, anon, admin, ALPHA, path, makeClient, passwords, excerpt } = ctx;

  console.log("=== the cookie jar takes names from the request ===");
  {
    /* A cookie's name is whatever was sent, and it becomes a property name.
     * With a plain object that means a request can name something every
     * object already has, and a reader doing `if (cookies[name])` gets a
     * truthy inherited function for a cookie nobody sent.
     */
    const { parseCookies } = require("../../lib/auth.js");

    check("a cookie is read back under its own name",
      parseCookies("azadocs_session=abc; other=1").get("azadocs_session"), "abc");
    check("...and a name nobody sent is absent",
      parseCookies("other=1").get("azadocs_session"), undefined);
    check("a name every object has is a key like any other, not something inherited",
      [parseCookies("other=1").get("toString"),
        parseCookies("toString=hello").get("toString")],
      [undefined, "hello"]);
    check("...and the jar is a Map, so there are no property names to collide with",
      parseCookies("a=b") instanceof Map, true);
    check("a value that is not valid percent-encoding arrives as it was sent",
      parseCookies("azadocs_session=%E0%A4%A").get("azadocs_session"), "%E0%A4%A");
  }

  console.log("=== password hashing ===");
  {
    const hash = await passwords.hashPassword("correct horse battery");
    check("the stored form names its algorithm", hash.startsWith("scrypt$"), true);
    check("...and its parameters", /^scrypt\$N=\d+,r=\d+,p=\d+\$/.test(hash), true);
    check("the plaintext is nowhere in it", hash.includes("correct"), false);

    const again = await passwords.hashPassword("correct horse battery");
    check("the same password hashes differently (per-user salt)", hash === again, false);

    check("the right password verifies", await passwords.verifyPassword("correct horse battery", hash), true);
    check("a wrong one does not", await passwords.verifyPassword("correct horse batteru", hash), false);
    check("a corrupt hash fails closed", await passwords.verifyPassword("x", "not-a-hash"), false);
    check("an empty hash fails closed", await passwords.verifyPassword("x", ""), false);

    check("weak parameters are flagged for upgrade", passwords.needsRehash("scrypt$N=1024,r=8,p=1$AA$BB"), true);
    check("current parameters are not", passwords.needsRehash(hash), false);

    check("short passwords are refused", passwords.validatePassword("short1").ok, false);
    check("common passwords are refused", passwords.validatePassword("password123").ok, false);
    check("a password containing the username is refused",
      passwords.validatePassword("azarules99", { username: "aza" }).ok, false);
    check("a reasonable password is accepted", passwords.validatePassword("kettle-drum-fourteen").ok, true);
  }

  console.log("=== the shell is checked for, every time ===");
  {
    // Every asset in the page is addressed with a ?v= that changes when the
    // file does, which is the whole cache story here — and it only works if the
    // page naming them is itself fresh. The shell went out with an ETag and no
    // Cache-Control at all, which leaves it to heuristics: a browser, or
    // anything in front of it, is entitled to hold the old page and go on
    // asking for the old stylesheet by its old address for as long as it likes.
    for (const address of ["/", "/links", `/${ALPHA}`]) {
      const page = await anon.get(address);
      check(`${address} is served as the app shell`, page.status, 200);
      check(`...and says to revalidate before reusing it`,
        /no-cache/.test(String(page.headers["cache-control"] || "")), true);
    }

    // no-cache means "keep it, but ask" — not "do not keep it" — so the usual
    // answer is still a 304 rather than the page again.
    const first = await anon.get("/");
    const again = await anon.get("/", { "If-None-Match": first.headers.etag });
    check("...which is a cheap question when nothing has changed", again.status, 304);
  }

  console.log("=== the library is private by default ===");
  {
    check("an anonymous session is not authenticated", (await anon.get("/api/session")).body.authenticated, false);
    check("...and says reads are not public", (await anon.get("/api/session")).body.publicReads, false);
    check("listing documents is refused", (await anon.get("/api/docs")).status, 401);
    check("reading one is refused", (await anon.get(`/api/docs/${ALPHA}`)).status, 401);
    check("searching is refused", (await anon.get("/api/docs/search?q=alpha")).status, 401);
    check("the recycle bin is refused", (await anon.get("/api/recycle-bin")).status, 401);
    check("writing is refused", (await anon.post("/api/docs", { fileName: "x.md", content: "x" })).status, 401);

    // The documents live inside the static root, so this is the leak that
    // would bypass every guard above.
    check("raw document files are not served statically", (await anon.get("/docs/alpha.md")).status, 404);

    // The share template is a shell full of placeholders; only /s/:token
    // renders it with a document behind it.
    check("the raw share template is not served", (await anon.get("/share.html")).status, 404);

    check("health stays public for monitoring", (await anon.get("/healthz")).status, 200);
  }

  console.log("=== the seeded admin ===");
  {
    const bad = await anon.post("/api/auth/login", { username: "aza", password: "wrong-password" });
    check("a wrong password is refused", bad.status, 401);
    check("the error does not say whether the account exists", bad.body.error, "Incorrect username or password.");

    const missing = await anon.post("/api/auth/login", { username: "nobody-here", password: "wrong-password" });
    check("an unknown account gives the identical error", missing.body.error, bad.body.error);
    check("...and the identical status", missing.status, bad.status);
  }

  console.log("=== signing in ===");
  {
    const res = await admin.post("/api/auth/login", { username: "aza", password: "lolface123" });
    check("the seeded credentials work", res.status, 200);
    check("the response says who you are", res.body.user.username, "aza");
    check("...and with what role", res.body.user.role, "admin");
    check("a CSRF token is issued", typeof res.body.csrfToken === "string" && res.body.csrfToken.length > 20, true);

    const cookie = res.setCookies.find((c) => c.startsWith("azadocs_session="));
    check("the session arrives as a cookie", Boolean(cookie), true);
    check("script cannot read it", /HttpOnly/i.test(cookie), true);
    check("it is not sent cross-site", /SameSite=Strict/i.test(cookie), true);
    check("it is scoped to the whole app", /Path=\/(;|$)/i.test(cookie), true);
    check("the session value is not the user id", cookie.includes(res.body.user.id), false);

    // The password is public knowledge by construction.
    check("the seeded account must change its password", res.body.user.mustChangePassword, true);
    check("...and is blocked until it does", (await admin.get("/api/docs")).status, 403);
    check("...with a code the client can act on",
      (await admin.get("/api/docs")).body.code, "password_change_required");
  }

  console.log("=== the forced password change ===");
  {
    const wrongCurrent = await admin.post("/api/auth/password", {
      currentPassword: "not-it",
      newPassword: "kettle-drum-fourteen"
    });
    check("it still requires the current password", wrongCurrent.status, 400);

    const weak = await admin.post("/api/auth/password", {
      currentPassword: "lolface123",
      newPassword: "short"
    });
    check("a weak new password is refused", weak.status, 400);

    const same = await admin.post("/api/auth/password", {
      currentPassword: "lolface123",
      newPassword: "lolface123"
    });
    check("reusing the current password is refused", same.status, 400);

    const ok = await admin.post("/api/auth/password", {
      currentPassword: "lolface123",
      newPassword: "kettle-drum-fourteen"
    });
    check("a good one is accepted", ok.status, 200);
    check("the flag clears", ok.body.user.mustChangePassword, false);
    check("the block lifts", (await admin.get("/api/docs")).status, 200);
    check("the old password no longer works",
      (await makeClient(server.origin).post("/api/auth/login", { username: "aza", password: "lolface123" })).status, 401);
  }

  console.log("=== changing a password ends other sessions ===");
  {
    const second = makeClient(server.origin);
    await second.post("/api/auth/login", { username: "aza", password: "kettle-drum-fourteen" });
    check("a second sign-in works", (await second.get("/api/docs")).status, 200);

    await admin.post("/api/auth/password", {
      currentPassword: "kettle-drum-fourteen",
      newPassword: "kettle-drum-fifteen"
    });

    check("the other session is gone", (await second.get("/api/docs")).status, 401);
    check("the session that changed it keeps working", (await admin.get("/api/docs")).status, 200);
  }

  console.log("=== CSRF ===");
  {
    const saved = admin.csrf;

    admin.csrf = "";
    const noToken = await admin.post("/api/docs", { fileName: "csrf-test.md", content: "x" });
    check("a write with no CSRF token is refused", noToken.status, 403);
    check("...and says why", noToken.body.code, "csrf");

    admin.csrf = "a-token-of-the-right-shape-but-wrong";
    check("a write with the wrong token is refused",
      (await admin.post("/api/docs", { fileName: "csrf-test.md", content: "x" })).status, 403);

    admin.csrf = saved;
    check("a write with the right token succeeds",
      (await admin.post("/api/docs", { fileName: "csrf-test.md", content: "x" })).status, 201);

    const crossOrigin = await admin.post("/api/docs", { fileName: "evil.md", content: "x" },
      { Origin: "https://evil.example.com" });
    check("a cross-origin write is refused even with a valid token", crossOrigin.status, 403);

    // The origin this test server was started as, and loopback, are the
    // origins it answers on; a write that names one of them is same-site.
    check("a same-origin write with a valid token succeeds",
      (await admin.post("/api/docs", { fileName: "csrf-same-origin.md", content: "y" },
        { Origin: `http://localhost:${new URL(server.origin).port}` })).status, 201);
    check("an Origin that is not a URL is refused, not thrown at",
      (await admin.post("/api/docs", { fileName: "csrf-bad-origin.md", content: "z" },
        { Origin: "not a url" })).status, 403);

    check("reads do not need a CSRF token", (await admin.get("/api/docs")).status, 200);
  }

  console.log("=== the origin check holds behind a proxy ===");
  {
    /* It used to switch itself off under TRUST_PROXY, on the grounds that
     * behind a proxy the request's idea of its origin could legitimately
     * differ from the public one — which meant the deployment that most
     * needed it, the public one behind a reverse proxy, was the one without
     * it. It compares against configured origins now, so the proxy setting
     * has nothing to do with it.
     */
    const { startTestServer: startProxied } = require("../helpers/server");
    const proxied = await startProxied({
      env: { TRUST_PROXY: "true", PUBLIC_BASE_URL: "https://docs.example.test", ALLOWED_ORIGINS: "https://also.example.test, not-a-url" }
    });
    try {
      const client = makeClient(proxied.origin);
      await client.post("/api/auth/login", { username: "aza", password: "lolface123" });
      await client.post("/api/auth/password", { currentPassword: "lolface123", newPassword: "kettle-drum-thirty" });

      const evil = await client.post("/api/docs", { fileName: "evil.md", content: "x" },
        { Origin: "https://evil.example.com" });
      check("behind a proxy, a cross-origin write is still refused", evil.status, 403);
      check("...as cross-origin, not as a bad token", evil.body.error, "Cross-origin request refused.");

      check("the public origin is accepted",
        (await client.post("/api/docs", { fileName: "ok-1.md", content: "x" },
          { Origin: "https://docs.example.test" })).status, 201);
      check("...and so is one listed in ALLOWED_ORIGINS",
        (await client.post("/api/docs", { fileName: "ok-2.md", content: "x" },
          { Origin: "https://also.example.test" })).status, 201);
      check("...and loopback on this port, so localhost needs no setting",
        (await client.post("/api/docs", { fileName: "ok-3.md", content: "x" },
          { Origin: `http://127.0.0.1:${new URL(proxied.origin).port}` })).status, 201);
      check("a listed entry that is not a URL is ignored rather than fatal",
        (await client.post("/api/docs", { fileName: "ok-4.md", content: "x" },
          { Origin: "https://docs.example.test" })).status, 201);
    } finally {
      await proxied.stop();
    }
  }

  console.log("=== roles ===");
  {
    const created = await admin.post("/api/users", {
      username: "viewer-account",
      password: "kettle-drum-sixteen",
      role: "viewer"
    });
    check("an admin can create an account", created.status, 201);
    check("it starts in the requested role", created.body.user.role, "viewer");
    check("...and must set its own password", created.body.user.mustChangePassword, true);

    check("a duplicate username is refused",
      (await admin.post("/api/users", { username: "viewer-account", password: "kettle-drum-sixteen" })).status, 400);
    check("an invalid username is refused",
      (await admin.post("/api/users", { username: "Bad Name!", password: "kettle-drum-sixteen" })).status, 400);
    check("a weak password is refused at creation",
      (await admin.post("/api/users", { username: "weakling", password: "abc" })).status, 400);

    const viewer = makeClient(server.origin);
    await viewer.post("/api/auth/login", { username: "viewer-account", password: "kettle-drum-sixteen" });
    await viewer.post("/api/auth/password", {
      currentPassword: "kettle-drum-sixteen",
      newPassword: "viewer-own-password"
    });

    check("a viewer can read", (await viewer.get("/api/docs")).status, 200);
    check("a viewer cannot create a document",
      (await viewer.post("/api/docs", { fileName: "nope.md", content: "x" })).status, 403);
    check("a viewer cannot delete one",
      (await viewer.post(`/api/docs/${ALPHA}/delete`, { mode: "soft" })).status, 403);
    check("a viewer cannot make folders",
      (await viewer.post("/api/folders", { name: "Nope" })).status, 403);
    check("a viewer cannot share",
      (await viewer.post(`/api/docs/${ALPHA}/share`)).status, 403);
    check("a viewer cannot list accounts", (await viewer.get("/api/users")).status, 403);
    check("...and the refusal is 403, not 401", (await viewer.get("/api/users")).body.code, "forbidden");

    // Promotion has to take effect for the session that is already open.
    const viewerId = created.body.user.id;
    await admin.patch(`/api/users/${viewerId}`, { role: "editor" });
    check("promotion to editor is immediate",
      (await viewer.post("/api/docs", { fileName: "editor-made.md", content: "x" })).status, 201);
    check("an editor can share", (await viewer.post(`/api/docs/${ALPHA}/share`)).status, 201);
    check("an editor still cannot manage accounts", (await viewer.get("/api/users")).status, 403);
    // Account management is admin-only end to end, not just hidden in the UI.
    check("an editor cannot create an account",
      (await viewer.post("/api/users", { username: "sneaky", password: "kettle-drum-nineteen" })).status, 403);
    check("an editor cannot delete one",
      (await viewer.del(`/api/users/${created.body.user.id}`)).status, 403);
    check("an editor cannot change a role",
      (await viewer.patch(`/api/users/${created.body.user.id}`, { role: "admin" })).status, 403);
    check("an editor cannot reset a password",
      (await viewer.post(`/api/users/${created.body.user.id}/password`, { password: "kettle-drum-twenty" })).status, 403);
    check("...and no account was created by any of that",
      (await admin.get("/api/users")).body.users.some((u) => u.username === "sneaky"), false);
    check("an editor cannot erase from the archive",
      (await viewer.del("/api/archive/whatever.md", { confirmFile: "whatever.md" })).status, 403);

    await admin.patch(`/api/users/${viewerId}`, { disabled: true });
    check("disabling an account kills its session immediately",
      (await viewer.get("/api/docs")).status, 401);
    check("...and it cannot sign back in",
      (await makeClient(server.origin).post("/api/auth/login",
        { username: "viewer-account", password: "viewer-own-password" })).status, 401);

    await admin.patch(`/api/users/${viewerId}`, { disabled: false });
    check("re-enabling lets it sign in again",
      (await makeClient(server.origin).post("/api/auth/login",
        { username: "viewer-account", password: "viewer-own-password" })).status, 200);
  }

  console.log("=== an admin cannot lock everyone out ===");
  {
    const me = (await admin.get("/api/session")).body.user;

    check("you cannot demote yourself", (await admin.patch(`/api/users/${me.id}`, { role: "viewer" })).status, 400);
    check("you cannot disable yourself", (await admin.patch(`/api/users/${me.id}`, { disabled: true })).status, 400);
    check("you cannot delete yourself", (await admin.del(`/api/users/${me.id}`)).status, 400);

    // With a second admin present the last-admin guard must stop guarding.
    const other = await admin.post("/api/users", {
      username: "second-admin",
      password: "kettle-drum-seventeen",
      role: "admin"
    });
    check("a second admin can be created", other.status, 201);
    check("the last-admin guard now allows a demotion",
      (await admin.patch(`/api/users/${other.body.user.id}`, { role: "viewer" })).status, 200);
    check("...and a deletion", (await admin.del(`/api/users/${other.body.user.id}`)).status, 200);
  }

  console.log("=== admin password reset ===");
  {
    const target = (await admin.get("/api/users")).body.users.find((u) => u.username === "viewer-account");
    const reset = await admin.post(`/api/users/${target.id}/password`, { password: "admin-set-password" });
    check("an admin can reset someone's password", reset.status, 200);
    check("...which forces them to choose their own", reset.body.user.mustChangePassword, true);

    const client = makeClient(server.origin);
    check("the reset password works", (await client.post("/api/auth/login",
      { username: "viewer-account", password: "admin-set-password" })).status, 200);
    check("...and they are blocked until they change it", (await client.get("/api/docs")).status, 403);
  }

  console.log("=== sign out ===");
  {
    const client = makeClient(server.origin);
    await client.post("/api/auth/login", { username: "aza", password: "kettle-drum-fifteen" });
    check("signed in", (await client.get("/api/docs")).status, 200);

    const out = await client.post("/api/auth/logout");
    check("signing out succeeds", out.status, 200);
    check("the cookie is cleared", client.jar.has("azadocs_session"), false);
    check("the session no longer works", (await client.get("/api/docs")).status, 401);
  }

  console.log("=== a body of the wrong shape is refused at the edge, by name ===");
  {
    // Every handler reads its body through one helper now, so the shape of a
    // refusal is the same everywhere: a 400 that says which field. Before,
    // a password sent as an object became the string "[object Object]" and
    // went on to be hashed.
    const wrongShape = await admin.post("/api/users", { username: "shape", password: { $gt: "" } });
    check("a password that is not a string is refused", wrongShape.status, 400);
    check("...naming the field", wrongShape.body.error, "password must be a string.");

    const wrongEnum = await admin.post("/api/users", { username: "shape", password: "kettle-drum-nineteen", role: "root" });
    check("a role off the list is refused", wrongEnum.status, 400);
    check("...by the store, which owns what a role is", /Role must be one of/.test(wrongEnum.body.error), true);

    const wrongFlag = await admin.post("/api/users", { username: "shape", password: "kettle-drum-nineteen", mustChangePassword: "yes" });
    check("a flag that is not a boolean is refused", wrongFlag.status, 400);
    check("...naming the field", wrongFlag.body.error, "mustChangePassword must be true or false.");

    const notObject = await admin.post("/api/users", ["not", "an", "object"]);
    check("a body that is not an object is treated as empty, and the store says what is missing",
      notObject.status, 400);

    const extra = await admin.post("/api/users", { username: "shape-extra", password: "kettle-drum-nineteen", role: "viewer", surprise: 1 });
    check("a field nobody asked for is ignored, not refused", extra.status, 201);
    check("...and does not come back", "surprise" in extra.body.user, false);

    const spaced = await admin.post("/api/users", { username: "spaced", password: " leading space kept ", role: "viewer", mustChangePassword: false });
    check("a password is taken exactly as sent", spaced.status, 201);
    check("...spaces and all",
      (await makeClient(server.origin).post("/api/auth/login", { username: "spaced", password: " leading space kept " })).status, 200);
    check("...so the trimmed one is a different password",
      (await makeClient(server.origin).post("/api/auth/login", { username: "spaced", password: "leading space kept" })).status, 401);
  }

  console.log("=== the first admin's password is made, not known ===");
  {
    /* Every other suite boots with SEED_ADMIN_PASSWORD set, which is the
     * scripted-setup path. This boots one without it — a fresh state
     * directory, no accounts — and reads the password off the boot log,
     * because that is the only place it ever appears.
     */
    const { startTestServer: startFresh } = require("../helpers/server");
    const os = require("os");
    const fsp = require("fs/promises");
    const stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), "azadocs-seed-"));
    await fsp.mkdir(path.join(stateDir, "docs"), { recursive: true });
    const fresh = await startFresh({ stateDir, env: { SEED_ADMIN_PASSWORD: "" } });
    try {
      const log = fresh.startupLog();
      const printed = /password: (\S+)/.exec(log)?.[1];
      check("a password is printed once at boot", typeof printed, "string");
      check("...and it is not the one that used to be in the README", printed === "lolface123", false);
      check("...and it is long enough to be worth having", printed.length >= 16, true);
      check("...and the log says it was generated", /generated just now/.test(log), true);

      const client = makeClient(fresh.origin);
      const login = await client.post("/api/auth/login", { username: "aza", password: printed });
      check("it signs the admin in", login.status, 200);
      check("...who must change it before doing anything else", login.body.user.mustChangePassword, true);
      check("a second boot of the same store makes no new admin and prints no password",
        await (async () => {
          await fresh.stop();
          const again = await startFresh({ stateDir, env: { SEED_ADMIN_PASSWORD: "" } });
          const second = again.startupLog();
          await again.stop();
          return /password:/.test(second);
        })(), false);
    } finally {
      await fresh.stop().catch(() => {});
      await fsp.rm(stateDir, { recursive: true, force: true });
    }

    // The scripted path, which every other suite here is running on: the
    // password came from outside, so the log names the variable, not the value.
    check("a supplied password is not echoed back into the log",
      /password: \(from SEED_ADMIN_PASSWORD\)/.test(server.startupLog()), true);
    check("...and the value itself is nowhere in it", server.startupLog().includes("lolface123"), false);
  }

  console.log("=== stored credentials on disk ===");
  {
    /* Read straight out of the database rather than through the store, for the
     * same reason this used to read the JSON file rather than call a getter:
     * the question is what is actually written down, and a method that returns
     * a tidied-up view of it cannot answer that.
     */
    const Database = require("better-sqlite3");
    const db = new Database(path.join(server.stateDir, "data", "azadocs.db"), { readonly: true });
    try {
      const stored = /** @type {any} */ (db.prepare("SELECT * FROM users WHERE username = ?").get("aza"));
      check("no plaintext password is stored", "password" in stored, false);
      check("the hash is a scrypt record", stored.password_hash.startsWith("scrypt$"), true);

      const everyUser = db.prepare("SELECT * FROM users").all();
      check("no known password appears anywhere in the table",
        JSON.stringify(everyUser).includes("kettle-drum-fifteen"), false);

      const sessions = /** @type {any[]} */ (db.prepare("SELECT * FROM sessions").all());
      const cookieValue = [...makeClient(server.origin).jar.values()][0];
      check("session ids are stored hashed, not raw",
        sessions.some((s) => s.id === cookieValue), false);
      check("a stored id is a sha256 digest",
        sessions.every((s) => /^[a-f0-9]{64}$/.test(s.id)), true);
    } finally {
      db.close();
    }
  }

  console.log("=== share links ===");
  {
    const created = await admin.post("/api/docs/beta.md/share");
    check("an editor can publish one document", created.status, 201);
    check("the full URL is returned once", created.body.url.includes("/s/"), true);

    const token = created.body.url.split("/s/")[1];
    const stranger = makeClient(server.origin);

    check("anyone with the link can read that document",
      (await stranger.get(`/api/share/${token}`)).status, 200);
    check("...and gets the content", (await stranger.get(`/api/share/${token}`)).body.file, "beta.md");
    check("but still cannot list the library", (await stranger.get("/api/docs")).status, 401);
    check("...or read a different document", (await stranger.get(`/api/docs/${ALPHA}`)).status, 401);
    check("a made-up token is refused", (await stranger.get("/api/share/not-a-real-token")).status, 404);

    const page = await stranger.get(`/s/${token}`);
    check("the share page renders", page.status, 200);
    check("it is marked noindex", /noindex/.test(page.headers["x-robots-tag"] || ""), true);
    check("it does not ship the app shell", page.raw.includes('id="appShell"'), false);
    check("no unrendered template placeholders leak through", /__SHARE_[A-Z_]+__/.test(page.raw), false);

    // The page is served from /s/<token>, so a relative "js/share.js" resolves
    // to /s/js/share.js and 404s — which left the page blank with no error.
    const assetPaths = [...page.raw.matchAll(/(?:src|href)="([^"]+\.(?:js|css)[^"]*)"/g)]
      .map((m) => m[1])
      .filter((href) => !href.startsWith("http"));
    check("it references at least its own scripts", assetPaths.length >= 3, true);
    check("every local asset path is absolute, not relative to /s/",
      assetPaths.filter((href) => !href.startsWith("/")), []);

    for (const href of assetPaths) {
      const asset = await stranger.get(href);
      check(`  ${href} loads`, asset.status, 200);
    }
    check("...or the file explorer", page.raw.includes('id="docList"'), false);
    check("...or the editor", page.raw.includes('id="editorModal"'), false);

    const shares = (await admin.get("/api/shares")).body.shares;
    const record = shares.find((s) => s.file === "beta.md");
    check("the share is listed for managers", Boolean(record), true);
    check("the raw token is never listed", JSON.stringify(shares).includes(token), false);
    check("views are counted", record.views > 0, true);

    /* Taking a copy away is its own permission.
     *
     * Reading a document on a page and carrying the file off are different
     * decisions, and only the second one leaves the library — so it is not
     * read off "can view", and it is off until somebody turns it on.
     */
    check("a new link does not allow exporting", record.allowExport, false);
    check("...and the page is told so",
      (await stranger.get(`/api/share/${token}`)).body.allowExport, false);

    const allowed = await admin.patch("/api/docs/beta.md/share", { allowExport: true });
    check("a manager can allow it", allowed.status, 200);
    check("...and the share says so", allowed.body.share.allowExport, true);
    check("...as does the page", (await stranger.get(`/api/share/${token}`)).body.allowExport, true);

    check("a reader of the link cannot allow it themselves",
      (await stranger.patch("/api/docs/beta.md/share", { allowExport: true })).status, 401);
    check("and it takes a boolean, not a nudge",
      (await admin.patch("/api/docs/beta.md/share", { allowExport: "yes" })).status, 400);
    check("a document that is not shared has nothing to allow",
      (await admin.patch("/api/docs/never-shared.md/share", { allowExport: true })).status, 404);

    // Rotation is the only way to un-leak a URL.
    const rotated = await admin.post("/api/docs/beta.md/share");
    check("re-sharing reports that it rotated", rotated.body.rotated, true);
    check("the old link stops working", (await stranger.get(`/api/share/${token}`)).status, 404);
    const newToken = rotated.body.url.split("/s/")[1];
    check("the new link works", (await stranger.get(`/api/share/${newToken}`)).status, 200);
    // Replacing the URL is republishing the same document, not making a new
    // decision about it: a permission that quietly came back on (or off) when
    // a link was rotated would be one nobody could rely on.
    check("rotating the link keeps the export permission",
      (await stranger.get(`/api/share/${newToken}`)).body.allowExport, true);

    await admin.patch("/api/docs/beta.md/share", { allowExport: false });
    check("and it can be taken away again",
      (await stranger.get(`/api/share/${newToken}`)).body.allowExport, false);

    /* Drawing a PDF is the one thing the page cannot do for itself.
     *
     * Everything about how the document looks is decided in the reader's
     * browser and posted here as one self-contained file; this is the engine
     * that draws it. Who may ask is the question worth checking — a share
     * link is a credential anybody may be holding, and starting a browser is
     * the most expensive thing this server does.
     */
    const able = await stranger.get("/api/export/able");
    check("anyone may ask whether a PDF can be drawn here", able.status, 200);
    check("...and the answer is yes or no", typeof able.body.pdf, "boolean");

    const document_ = "<!doctype html><html><head><title>t</title></head><body><p>hello</p></body></html>";

    check("a stranger with no link cannot have one drawn",
      (await stranger.post("/api/export/pdf", { html: document_ })).status, 401);
    // A link that does not allow it is a refusal for a stranger and not for
    // whoever is signed in, so what is left is the ordinary question — who
    // are you — and the ordinary answer when nobody is.
    check("...nor with a link that was never published",
      (await stranger.post("/api/export/pdf", { html: document_, share: "not-a-real-token" })).status, 401);

    // Allowed again: the checks above turned it off to prove it could be.
    await admin.patch("/api/docs/beta.md/share", { allowExport: true });
    const byLink = await stranger.post("/api/export/pdf", { html: document_, share: newToken });
    const bySession = await admin.post("/api/export/pdf", { html: document_ });

    for (const [who, answer] of [["a reader of the link", byLink], ["a signed-in account", bySession]]) {
      if (answer.status === 503) {
        // No browser on this machine, which is a deployment this supports:
        // the page writes its own PDF when told so.
        check(`${who} is told there is no browser here`, answer.body.code, "no_renderer");
      } else {
        check(`${who} can have one drawn`, answer.status, 200);
        check("...and what comes back is a PDF", answer.raw.startsWith("%PDF"), true);
      }
    }

    check("a document with nothing in it is not drawn",
      (await admin.post("/api/export/pdf", { html: "" })).status, 400);

    await admin.patch("/api/docs/beta.md/share", { allowExport: false });
    check("taking the permission away takes the drawing with it, for a stranger",
      (await stranger.post("/api/export/pdf", { html: document_, share: newToken })).status, 401);
    // ...and not for the person who published it, who may read the document
    // whatever the link says about everybody else.
    check("...but not from whoever may read it anyway",
      [200, 503].includes((await admin.post("/api/export/pdf",
        { html: document_, share: newToken })).status), true);

    await admin.del("/api/docs/beta.md/share");
    check("revoking kills the link", (await stranger.get(`/api/share/${newToken}`)).status, 404);

    console.log("=== a share link is a statement, not an authority ===");
    {
      /* Possession of the token used to *be* the permission. Now the token
       * says which document the request is about and which audience the link
       * names, and decide() answers — which is what makes one row able to
       * close every public link in the library, and what stops a link being
       * a way into a space somebody was shut out of.
       *
       * The statements are written straight into the server's database,
       * through AccessStore itself: there is no route for writing one yet,
       * and the server is a different process, so this is also the check that
       * it notices.
       */
      // Named apart from the handle the sessions block above opens, which is
      // the same module in another scope and reads as a redeclaration.
      const Sqlite = require("better-sqlite3");
      const { AccessStore } = require("../../lib/access.js");
      const policy = new AccessStore({
        db: new Sqlite(path.join(server.stateDir, "data", "azadocs.db")),
        markdownDir: path.join(server.stateDir, "docs")
      });

      const link = await admin.post("/api/docs/beta.md/share");
      const token = link.body.url.split("/s/")[1];
      const reader = makeClient(server.origin);
      check("(a public link to a document in no space)",
        [link.status, link.body.share.audience], [201, "public"]);
      check("a stranger holding it reads the document",
        (await reader.get(`/api/share/${token}`)).status, 200);

      /* AWS's "block public access", in one row: an explicit deny beats
       * everything, so it kills every public link in the library at once —
       * existing ones included, which is the whole reason the row is a
       * statement rather than a flag on each link.
       */
      const blocked = policy.write({
        effect: "deny",
        subject: { kind: "public" },
        level: "read"
      });
      check("(deny read public, at the root)", blocked.ok, true);

      const refused = await reader.get(`/api/share/${token}`);
      check("...and the link stops working without being revoked", refused.status, 404);
      check("...saying exactly what a made-up token says, since anything else would confirm the document is there",
        refused.body,
        (await reader.get("/api/share/not-a-real-token")).body);

      const page = await reader.get(`/s/${token}`);
      check("...the page says the same", page.status, 404);
      check("...and names neither the document nor why",
        [page.raw.includes("beta"), page.raw.includes("no longer")], [false, false]);

      /* The other refusal, and the rule for which: saying "you no longer
       * have access" confirms the document exists, so it is served only to a
       * request carrying a valid session. Somebody who once qualified already
       * knew it was there; a stranger learns nothing.
       */
      const seen = await admin.get(`/s/${token}`);
      check("a request with a session is told what happened", seen.status, 403);
      check("...in a page of its own", seen.raw.includes("You no longer have access"), true);
      const seenJson = await admin.get(`/api/share/${token}`);
      check("...and the API says it too", [seenJson.status, seenJson.body.code], [403, "share_closed"]);


      await admin.patch("/api/docs/beta.md/share", { allowExport: true });
      check("...and so does drawing a PDF off the link",
        (await reader.post("/api/export/pdf",
          { html: "<!doctype html><p>hi</p>", share: token })).status,
        401);

      check("(the block is lifted)", policy.remove(blocked.id), true);
      check("...and the same link works again, never having been touched",
        (await reader.get(`/api/share/${token}`)).status, 200);

      /* A space-level switch rather than a statement: the operator saying
       * links out of this space may not be published to the world at all.
       * Said as a deny so the one algorithm explains it, which is also what
       * makes it beat an `allow read public` written on the space.
       */
      const made = await admin.post("/api/folders", { name: "Embargoed" });
      const inside = await admin.post("/api/docs",
        { fileName: "draft.md", content: "# Draft\n", folderId: made.body.folder.id });
      const insideLink = await admin.post(`/api/docs/${inside.body.file}/share`);
      check("(a link to a document in a space)", insideLink.status, 201);
      const insideToken = insideLink.body.url.split("/s/")[1];
      check("...which works", (await reader.get(`/api/share/${insideToken}`)).status, 200);

      policy.db.prepare("UPDATE spaces SET public_links_allowed = 0 WHERE dir_name = ?")
        .run("Embargoed");
      policy.forget();
      check("a space that does not allow public links closes the ones it has",
        (await reader.get(`/api/share/${insideToken}`)).status, 404);
      check("...and refuses a new one being made",
        (await admin.post(`/api/docs/${inside.body.file}/share`)).status, 403);
      check("...while a document elsewhere is unaffected",
        (await reader.get(`/api/share/${token}`)).status, 200);

      policy.db.prepare("UPDATE spaces SET public_links_allowed = 1 WHERE dir_name = ?")
        .run("Embargoed");
      policy.forget();
      check("...and switching it back on restores them",
        (await reader.get(`/api/share/${insideToken}`)).status, 200);

      /* A link for people rather than for the world. The token identifies
       * the document and the audience; the session identifies the account,
       * the group qualifies it, and then their own access decides — so a
       * link is never a way into a space somebody was shut out of.
       */
      check("an audience nothing understands is refused rather than read as public",
        (await admin.post("/api/docs/beta.md/share", { audience: "everyone" })).status, 400);
      check("...and so is a group that does not exist",
        (await admin.post("/api/docs/beta.md/share", { audience: "group:nobodies" })).status, 400);

      const forEveryone = await admin.post("/api/docs/beta.md/share",
        { audience: "group:everyone" });
      check("a link can name a group", [forEveryone.status, forEveryone.body.share.audience],
        [201, "group:everyone"]);
      const groupToken = forEveryone.body.url.split("/s/")[1];

      check("a stranger holding it is told nothing, since it is not for them",
        (await reader.get(`/api/share/${groupToken}`)).status, 404);
      check("...and the page is the generic one",
        (await reader.get(`/s/${groupToken}`)).status, 404);
      check("an account in the group reads it",
        (await admin.get(`/api/share/${groupToken}`)).status, 200);

      const shut = policy.write({
        effect: "deny",
        subject: { kind: "group", id: policy.groupByName("everyone").id },
        spaceDir: "",
        prefix: "beta.md",
        level: "read"
      });
      check("(the document is closed to the group the link names)", shut.ok, true);
      check("...so the link stops working for them too, link or no link",
        (await admin.get(`/api/share/${groupToken}`)).status, 403);
      policy.remove(shut.id);

      // Rotation keeps the audience: replacing the URL of a link shared with
      // a group must not quietly publish it to the world.
      const rotated = await admin.post("/api/docs/beta.md/share");
      check("rotating a group link keeps it a group link",
        rotated.body.share.audience, "group:everyone");
      check("...and a stranger still cannot read it",
        (await reader.get(`/api/share/${rotated.body.url.split("/s/")[1]}`)).status, 404);

      await admin.del("/api/docs/beta.md/share");
      await admin.del(`/api/docs/${inside.body.file}/share`);
      // The document first: deleting a folder rescues what is in it to the
      // top level rather than deleting it, which would leave this one there.
      await admin.post(`/api/docs/${inside.body.file}/delete`, { mode: "soft" });
      await admin.del(`/api/folders/${made.body.folder.id}`);
      policy.db.prepare("DELETE FROM grants").run();
      policy.ensureBaseline({ actor: "aza" });
      policy.db.close();
    }
  }

  console.log("=== the preview describes the document, not the app ===");
  {
    const body = [
      "---",
      "title: front matter must not leak",
      "---",
      "",
      "# Quarterly Planning",
      "",
      "We agreed to **ship** the [cart rewrite](https://example.com) in October.",
      "",
      "```js",
      "// # this is not a heading",
      "const secret = 1;",
      "```",
      ""
    ].join("\n");

    await admin.post("/api/docs", { fileName: "preview-fixture.md", content: body });
    const share = await admin.post("/api/docs/preview-fixture.md/share");
    const token = share.body.url.split("/s/")[1];
    const stranger = makeClient(server.origin);
    const page = (await stranger.get(`/s/${token}`)).raw;

    const meta = (property) => {
      const match = page.match(new RegExp(`<meta (?:property|name)="${property}" content="([^"]*)"`));
      return match ? match[1] : null;
    };

    // The document's own H1 beats the filename: "Quarterly Planning", not
    // "Preview Fixture".
    check("og:title comes from the document's heading", meta("og:title"), "Quarterly Planning");
    check("...and the tab title adds the site name",
      /<title>Quarterly Planning \| AzaDocs<\/title>/.test(page), true);

    const description = meta("og:description");
    console.log(`  (description: ${description})`);
    check("og:description is prose from the document", description.includes("cart rewrite"), true);
    check("...with the markdown syntax removed", /[*[\]`#]/.test(description), false);
    check("...and the front matter left out", description.includes("front matter"), false);
    check("...and nothing from inside a code fence", description.includes("secret"), false);
    check("...and it does not just repeat the title",
      description.toLowerCase().startsWith("quarterly planning"), false);

    check("og:type says article", meta("og:type"), "article");
    check("og:url is the share link itself", meta("og:url").endsWith(`/s/${token}`), true);
    check("...and canonical agrees", page.includes(`<link rel="canonical" href="${meta("og:url")}"`), true);
    check("og:site_name is the app", meta("og:site_name"), "AzaDocs");
    check("the modified time is real", Number.isFinite(Date.parse(meta("article:modified_time"))), true);
    check("twitter mirrors it", meta("twitter:title"), "Quarterly Planning");
    check("no placeholder survived", /__SHARE_[A-Z_]+__/.test(page), false);

    // There was an SVG card here once, generated per document, and Slack,
    // Discord and X all showed nothing for it — so it was removed rather than
    // fixed, and the preview went out with no picture at all. What those
    // services do render is a PNG, so that is what this points at now.
    console.log("=== the preview carries a picture a crawler can actually show ===");
    {
      const imageUrl = meta("og:image");
      check("there is an og:image", typeof imageUrl === "string" && imageUrl.length > 0, true);
      check("...and it is a PNG, which is the whole point", imageUrl.endsWith(".png"), true);
      check("...declared as one", meta("og:image:type"), "image/png");
      // A crawler resolves this against nothing, so a relative URL is a blank
      // card just as surely as an SVG is.
      check("...at an absolute URL", /^https?:\/\//.test(imageUrl), true);
      check("...with dimensions, so the card is laid out before it loads",
        [meta("og:image:width"), meta("og:image:height")], ["1200", "630"]);
      check("...and alt text", typeof meta("og:image:alt") === "string", true);

      check("twitter has the image too", meta("twitter:image"), imageUrl);
      check("...and asks for the large card", meta("twitter:card"), "summary_large_image");

      // The one that actually decides whether a picture appears: an unfurler
      // has no session, and this used to be the step everything else fell at.
      const asCrawler = makeClient(server.origin);
      const fetched = await asCrawler.getBytes(new URL(imageUrl).pathname);
      check("a crawler with no session can fetch it", fetched.status, 200);
      check("...and is served an image", fetched.headers["content-type"], "image/png");
      check("...that really is a PNG",
        fetched.body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), true);
      check("...and is not empty", fetched.body.length > 1000, true);

      check("the old per-document SVG route is still gone",
        (await stranger.get(`/s/${token}/card.svg`)).status, 404);
    }

    console.log("=== a revoked link stops describing what was behind it ===");
    await admin.del("/api/docs/preview-fixture.md/share");
    const gone = await stranger.get(`/s/${token}`);
    check("the page 404s", gone.status, 404);
    check("...and leaks neither the title", gone.raw.includes("Quarterly Planning"), false);
    check("...nor the content", gone.raw.includes("cart rewrite"), false);
  }

  console.log("=== summarising odd documents ===");
  {
    // These are the shapes that produce a nonsense preview if the stripper is
    // naive: a notebook is JSON, a diagram is graph syntax, and a document may
    // have no heading or no prose at all.
    const notebook = JSON.stringify({
      cells: [
        { cell_type: "code", source: ["print('hello')"] },
        { cell_type: "markdown", source: ["# Sales Analysis\n", "\n", "Exploring the **2026** dataset.\n"] }
      ]
    });
    check("a notebook's title comes from its first markdown cell",
      excerpt.extractTitle("nb.ipynb", notebook, "Nb"), "Sales Analysis");
    check("...and its summary from the same cell",
      excerpt.extractDescription("nb.ipynb", notebook, { title: "Sales Analysis" }),
      "Exploring the 2026 dataset.");
    check("a malformed notebook falls back rather than throwing",
      excerpt.extractDescription("nb.ipynb", "{ not json", { siteName: "AzaDocs" }),
      "A document shared from AzaDocs.");

    check("a diagram is described as one",
      excerpt.extractDescription("flow.mmd", "%% comment\ngraph TD\n  A-->B\n", {}),
      "Mermaid diagram — graph TD");

    check("a document with no heading keeps its filename title",
      excerpt.extractTitle("no-heading.md", "Just a paragraph.\n", "No Heading"), "No Heading");
    check("an empty document gets a sensible line",
      excerpt.extractDescription("empty.md", "   \n\n", { siteName: "AzaDocs" }),
      "A document shared from AzaDocs.");

    check("a setext heading works too",
      excerpt.extractTitle("s.md", "Underlined\n==========\n\nBody.\n", "S"), "Underlined");
    check("...and its underline is not prose",
      excerpt.extractDescription("s.md", "Underlined\n==========\n\nBody.\n", { title: "Underlined" }), "Body.");

    const long = "word ".repeat(200);
    const truncated = excerpt.extractDescription("long.md", long, {});
    check("a long document is truncated", truncated.length <= excerpt.MAX_DESCRIPTION_LENGTH, true);
    check("...on a word boundary, with an ellipsis", truncated.endsWith("…"), true);
    check("...and not mid-word", /\s\w+…$/.test(truncated) || /\w…$/.test(truncated) === false, true);

    // Anything derived from a document ends up in an HTML attribute.
    check("markup in a heading cannot escape the attribute",
      excerpt.extractTitle("x.md", '# Title with "quotes" & <b>tags</b>\n', "X").includes("<b>"), false);
  }

  console.log("=== a share follows its document, and dies with it ===");
  {
    const share = await admin.post(`/api/docs/${ALPHA}/share`);
    const token = share.body.url.split("/s/")[1];
    const stranger = makeClient(server.origin);

    const renamed = await admin.post(`/api/docs/${ALPHA}/rename`, { fileName: "alpha-renamed.md" });
    check("renaming the document succeeds", renamed.status, 200);
    check("the share link still resolves", (await stranger.get(`/api/share/${token}`)).status, 200);
    // The rename kept it in its folder, so the share now points at the same
    // directory with a new name on the end.
    const renamedPath = renamed.body.file;
    check("...to the new path", (await stranger.get(`/api/share/${token}`)).body.file, renamedPath);
    check("...which stayed in the same folder",
      renamedPath, `${ALPHA.slice(0, ALPHA.lastIndexOf("/") + 1)}alpha-renamed.md`);

    await admin.post(`/api/docs/${renamedPath}/delete`, { mode: "soft" });
    check("deleting the document revokes the share",
      (await stranger.get(`/api/share/${token}`)).status, 404);
  }

  console.log("=== the same name in two folders ===");
  {
    // The reason for the whole directory layout. Before this, the filename was
    // the identity and had to be unique across the library, so the second
    // README became README-1.md.
    await admin.post("/api/folders", { name: "Alpha" });
    await admin.post("/api/folders", { name: "Beta" });
    const folders = (await admin.get("/api/docs")).body.folders;
    const alphaId = folders.find((f) => f.name === "Alpha").id;
    const betaId = folders.find((f) => f.name === "Beta").id;

    const one = await admin.post("/api/docs", { fileName: "README.md", content: "# In Alpha\n", folderId: alphaId });
    const two = await admin.post("/api/docs", { fileName: "README.md", content: "# In Beta\n", folderId: betaId });
    const top = await admin.post("/api/docs", { fileName: "README.md", content: "# At the top\n" });

    check("a README in Alpha", one.body.file, "Alpha/README.md");
    check("...another in Beta", two.body.file, "Beta/README.md");
    check("...and one at the top level", top.body.file, "README.md");
    check("all three kept the name", [one, two, top].every((r) => r.status === 201), true);

    check("each reads back its own content",
      [(await admin.get("/api/docs/Alpha/README.md")).body.content.trim(),
        (await admin.get("/api/docs/Beta/README.md")).body.content.trim(),
        (await admin.get("/api/docs/README.md")).body.content.trim()],
      ["# In Alpha", "# In Beta", "# At the top"]);

    // Within one folder the name still has to be free.
    check("a second README in Alpha is refused",
      (await admin.post("/api/docs", { fileName: "README.md", content: "x", folderId: alphaId })).status, 409);

    // Moving one onto another is refused rather than silently suffixed.
    check("moving Beta's README into Alpha is refused",
      (await admin.put("/api/docs/Beta/README.md/folder", { folderId: alphaId })).status, 409);

    // Renaming a folder moves its directory and every document under it.
    await admin.put(`/api/folders/${alphaId}`, { name: "Alpha Renamed" });
    check("the document moved with its folder",
      (await admin.get("/api/docs/Alpha%20Renamed/README.md")).status, 200);
    check("...and is gone from the old path",
      (await admin.get("/api/docs/Alpha/README.md")).status, 404);

    // Deleting a folder rescues its documents to the top level rather than
    // deleting them, and a name already taken there gets a suffix.
    const before = (await admin.get("/api/docs")).body.docs.length;
    check("the folder is deleted", (await admin.del(`/api/folders/${betaId}`)).status, 200);
    const after = (await admin.get("/api/docs")).body.docs;
    check("deleting a folder keeps its documents", after.length, before);
    check("...moved to the top level, suffixed past the one already there",
      after.some((d) => d.file === "README-1.md"), true);
  }

};
