// Loads the real index.html + app.js in jsdom against a real server, so a
// load-time crash or a broken render shows up without needing a browser.
//
// The server is spawned by the suite against a throwaway state directory with a
// known corpus (see helpers/server.js), which is what lets the write paths —
// cut, paste, rename, folder create — be exercised for real.
const fs = require("fs");
const path = require("path");
const {
  appScriptPaths, appSource, coreSource, coreScriptPaths, modelScriptPaths, drawScriptPaths,
  styleSource, loadScript
} = require("./app-source.js");
const http = require("http");
const { JSDOM, VirtualConsole } = require("jsdom");
const { startTestServer, SEED_USERNAME, SEED_PASSWORD, TEST_PASSWORD } = require("./helpers/server");
const { createChecker } = require("./helpers/check.js");

const ROOT = path.join(__dirname, "..", "public");

// The whole client, for the checks that read it as text rather than run it.
const clientSource = appSource(ROOT);

const { check, finish } = createChecker("DOM");
const consoleErrors = [];

// A fixed sleep long enough for a slow machine is a slow suite everywhere else,
// and a fixed sleep short enough to be quick is a flake. Wait for the thing
// itself, and let the check that follows say what it found if it never happens.
// The same reasoning as the diagram page's waitFor: the ceiling is for
// "never", not for "slow", and suites now run several at a time.
async function waitUntil(condition, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

/* ...and the same wait for something that has to happen.
 *
 * waitUntil is deliberately neutral, because a few waits exist to give the
 * page a moment to do what it must *not* do and then read the silence. Most
 * of them wait for a thing the next line reaches for, and there an expiry was
 * silent: the module carried on without it and failed on whatever it touched
 * next. CI found one that way — a wait for a document to open gave up at six
 * seconds and was reported, fifteen seconds and one function later, as
 * `TypeError: Cannot set properties of null`.
 *
 * So this one fails, named after what it was waiting for, and stops the module
 * rather than running the rest of it against a state nothing ever reached.
 */
async function waitForIt(what, condition, timeout = 15000) {
  if (await waitUntil(condition, timeout)) {
    return true;
  }

  check(`(${what})`, `never happened in ${timeout}ms`, "it happened");
  throw new Error(`${what} never happened in ${timeout}ms`);
}

let ORIGIN = "";

let sendCookies = () => "";
/** @type {(res: import("http").IncomingMessage) => void} */
let receiveCookies = () => {};

/** @returns {Promise<{ status: number, body: string }>} */
function get(pathname) {
  return new Promise((resolve, reject) => {
    const headers = sendCookies() ? { Cookie: sendCookies() } : {};
    http.get(`${ORIGIN}${pathname}`, { headers }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        receiveCookies(res);
        resolve({ status: res.statusCode, body: data });
      });
    }).on("error", (error) => reject(named("GET", pathname, error)));
  });
}

/* A request that never arrived, said in a way a failing run can use.
 *
 * The page logs whatever message the rejection carries — so a reset socket
 * reached the suite's last check as "read ECONNRESET" and nothing else, in a
 * run of three hundred checks. It says which request now.
 */
function named(method, pathname, error) {
  // The code as well as the message: "read ECONNRESET" and "connect
  // ETIMEDOUT" are different faults with the same shape.
  const code = error.code ? ` (${error.code})` : "";
  return new Error(`the page's ${method} ${pathname} never arrived: ${error.message}${code}`,
    { cause: error });
}

(async () => {
  const server = await startTestServer();
  ORIGIN = server.origin;
  console.log(`  (test server on ${ORIGIN}, state in ${server.stateDir})`);

  try {
    await run(server);
  } finally {
    await server.stop();
  }

  process.exit(finish());
})().catch((error) => {
  console.error(error);
  process.exit(1);
});

async function run(server) {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8")
    .replace(/__EMBED_[A-Z_]+__/g, "x")
    // Strip the CDN tags; their globals are stubbed below.
    .replace(/<link[^>]+cdn[^>]+>/g, "")
    .replace(/<script[^>]+https:[^>]+><\/script>/g, "")
    .replace(/<script src="js\/app\.js[^"]*" defer><\/script>/, "");

  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (e) => consoleErrors.push(`jsdomError: ${e.message}`));
  virtualConsole.on("error", (...args) => consoleErrors.push(`console.error: ${args.join(" ")}`));

  const dom = new JSDOM(html, {
    url: ORIGIN,
    runScripts: "outside-only",
    pretendToBeVisual: true,
    virtualConsole
  });

  const { window } = dom;

  // Browsers put these on window; jsdom does not. markdown-core stashes the TeX
  // of a maths block as base64 through TextEncoder, so without them rendering
  // any document containing maths throws and the open silently gives up.
  window.TextEncoder = TextEncoder;
  window.TextDecoder = TextDecoder;

  // Nor does it implement object URLs, which is how a pasted picture is shown
  // on the page before its upload finishes.
  let objectUrls = 0;
  window.URL.createObjectURL = () => `blob:${ORIGIN}/${++objectUrls}`;
  window.URL.revokeObjectURL = () => {};

  // jsdom has no layout, so it implements no scrolling. The app only ever uses
  // this to be polite about where it just put something.
  window.Element.prototype.scrollIntoView = function scrollIntoView() {};

  // Third-party globals the app expects to already be on the page.
  //
  // A stand-in for marked. It only has to produce the shapes the editor works
  // on — a table, a code block, a paragraph — because what is under test in
  // this suite is what the editor does with a rendering, not how markdown is
  // parsed. The parsing itself is marked's, and the serializers that read these
  // shapes back are checked against the real library in the visual suite.
  const escape = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  // One block at a time. The reading view hands marked a whole document while
  // the editor hands it a single block, so parse() below splits the input first
  // and this renders each piece.
  const renderOneBlock = (md) => {
      const text = String(md);

      if (text.trim() === "") {
        return "";
      }

      const fence = text.match(/^ {0,3}(?:```|~~~)(\S*)[^\n]*\n([\s\S]*?)(?:\n)?(?:```|~~~)\s*$/);
      if (fence) {
        return `<pre><code class="language-${escape(fence[1])}">${escape(fence[2])}\n</code></pre>`;
      }

      const lines = text.split("\n").filter((line) => line.trim() !== "");
      const isTable = lines.length >= 2 && lines[0].includes("|") && /^[\s|:-]*-[\s|:-]*$/.test(lines[1]);
      if (isTable) {
        const cells = (line) => line.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map((c) => c.trim());
        const head = cells(lines[0]).map((c) => `<th>${escape(c)}</th>`).join("");
        const body = lines.slice(2)
          .map((line) => `<tr>${cells(line).map((c) => `<td>${escape(c)}</td>`).join("")}</tr>`)
          .join("");
        return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
      }

      // Real marked passes block-level raw HTML straight through. markdown-core
      // depends on that: it rewrites a maths block into a placeholder div
      // carrying the TeX, and expects the renderer to hand it back untouched.
      if (/^<[a-z]/i.test(text.trim())) {
        return text.trim();
      }

      // GFM task lists, rendered the way marked renders them — the checkbox
      // disabled, which is exactly the default the app has to override.
      if (lines.length > 0 && lines.every((line) => /^\s*([-*+]|\d+[.)])\s/.test(line))) {
        const items = lines.map((line) => {
          const item = line.replace(/^\s*([-*+]|\d+[.)])\s+/, "");
          const task = item.match(/^\[([ xX])\]\s+([\s\S]*)$/);
          return task
            ? `<li><input${task[1] === " " ? "" : " checked=\"\""} disabled="" type="checkbox"> ${escape(task[2])}</li>`
            : `<li>${escape(item)}</li>`;
        }).join("");
        return `<ul>${items}</ul>`;
      }

      // Inline images, because a document that has had one pasted into it has
      // to render as a picture and serialize back out of one.
      const inline = text.replace(/[<>]/g, "")
        .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g,
          (_, alt, src) => `<img src="${escape(src)}" alt="${escape(alt)}">`);

      return `<p>${inline}</p>`;
  };

  window.marked = {
    setOptions() {},
    parse(md) {
      const text = String(md);

      // Chunk with the app's own splitter rather than on blank lines, so a
      // fence containing one is not torn in half. It is loaded by the time any
      // rendering happens; before that there is only ever a single block.
      const split = window.VisualEditor?.splitBlocks;
      if (!split) {
        return renderOneBlock(text);
      }

      return split(text).map((block) => renderOneBlock(block.source)).filter(Boolean).join("\n");
    }
  };
  window.DOMPurify = { sanitize: (html) => html };
  window.mermaid = { initialize() {}, render: async () => ({ svg: "<svg></svg>" }) };
  // Knows one language and genuinely rewrites the markup for it, so the
  // live-highlighting checks below are moving the DOM the caret stands in
  // rather than watching a stub hand the source straight back.
  window.hljs = {
    getLanguage: (name) => (name === "javascript" ? { name } : null),
    highlightAuto: (s) => ({ value: s }),
    highlight: (s) => ({ value: String(s).replace(/\b(const|return)\b/g, '<span class="hljs-keyword">$1</span>') })
  };
  // KaTeX replaces the placeholder's contents with typeset maths and leaves the
  // TeX attribute alone; that is all this suite needs it to do.
  window.katex = {
    renderToString: (t) => t,
    render: (tex, node) => { node.textContent = tex; }
  };
  window.renderMathInElement = () => {};
  window.svgPanZoom = () => ({ destroy() {}, resize() {}, fit() {}, center() {}, updateBBox() {} });

  // jsdom implements no execCommand at all. Enough of insertText to be real —
  // it is how the app inserts into a textarea without wiping the undo stack, so
  // a suite where it always fell through to the fallback would never exercise
  // the path a browser actually takes.
  // Every 5xx the page was answered with, so a failing run can name the
  // request rather than only the sentence the server gives a reader.
  const serverFailures = [];

  const execCommands = [];
  // The names on their own are what most checks want; one wants the value
  // that went with it — the address a link command was given, which is the
  // only part of it the app chose.
  const execCommandCalls = [];
  window.document.execCommand = (name, _ui, value) => {
    execCommands.push(name);
    execCommandCalls.push({ name, value });

    if (name !== "insertText") {
      return false;
    }

    const field = /** @type {HTMLInputElement | HTMLTextAreaElement} */ (window.document.activeElement);
    if (!field || !["TEXTAREA", "INPUT"].includes(field.tagName)) {
      return false;
    }

    const start = field.selectionStart ?? 0;
    const end = field.selectionEnd ?? start;
    field.value = `${field.value.slice(0, start)}${value}${field.value.slice(end)}`;
    const at = start + String(value).length;
    field.setSelectionRange(at, at);
    return true;
  };

  // jsdom builds neither a clipboard nor a secure context, and the app checks
  // for both before it will use the modern path.
  const clipboardWrites = [];
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
  Object.defineProperty(window.navigator, "clipboard", {
    configurable: true,
    value: { writeText: (text) => { clipboardWrites.push(String(text)); return Promise.resolve(); } }
  });

  // Cookie jar for the proxy below. The app's session is an httpOnly cookie, so
  // there is nothing for the page script to carry — the transport has to.
  const cookieJar = new Map();

  function cookieHeader() {
    return [...cookieJar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  sendCookies = cookieHeader;
  receiveCookies = absorbCookies;

  function absorbCookies(res) {
    for (const raw of res.headers["set-cookie"] || []) {
      const [pair] = raw.split(";");
      const index = pair.indexOf("=");
      const name = pair.slice(0, index).trim();
      const value = pair.slice(index + 1).trim();
      if (value) {
        cookieJar.set(name, value);
      } else {
        cookieJar.delete(name);
      }
    }
  }

  // jsdom's Blob has no arrayBuffer(), so the bytes come out through the one
  // reader it does implement.
  const blobBytes = (blob) => new Promise((resolve, reject) => {
    const reader = new window.FileReader();
    reader.onload = () => resolve(Buffer.from(/** @type {ArrayBuffer} */ (reader.result)));
    reader.onerror = () => reject(reader.error || new Error("Could not read blob"));
    reader.readAsArrayBuffer(blob);
  });

  // Proxy fetch to the spawned server so the app sees a real corpus.
  window.fetch = /** @type {any} */ (async (url, options = {}) => {
    const target = String(url).startsWith("http") ? String(url) : `${ORIGIN}${url}`;
    const method = (options.method || "GET").toUpperCase();
    /* Anything the server answered with a 500. The page says "the error has
     * been logged" and nothing else — which is right for a reader and no use
     * to a failing run, because that sentence is the same whichever request
     * produced it. The last check in this suite names them.
     */
    const makeResponse = (status, body) => {
      if (status >= 500) {
        serverFailures.push({ method, url: String(url), status });
      }

      return responseOf(status, body);
    };

    // jsdom has no Response constructor, so hand back the shape requestJson uses.
    const responseOf = (status, body) => ({
      status,
      ok: status >= 200 && status < 300,
      async json() { return JSON.parse(body); },
      async text() { return body; }
    });

    // A FormData body is what the browser turns into a multipart request. The
    // app sends one when attaching an image, so the proxy has to encode it the
    // same way rather than writing "[object FormData]" down the socket.
    let payload = options.body;
    let extraHeaders = {};

    if (payload && typeof payload !== "string" && typeof /** @type {any} */ (payload).entries === "function") {
      const boundary = `----domsuite${Math.random().toString(16).slice(2)}`;
      const chunks = [];

      for (const [name, value] of /** @type {FormData} */ (payload).entries()) {
        if (value instanceof window.Blob) {
          chunks.push(Buffer.from(
            `--${boundary}\r\n`
            + `Content-Disposition: form-data; name="${name}"; filename="${/** @type {File} */ (value).name || "file"}"\r\n`
            + `Content-Type: ${value.type || "application/octet-stream"}\r\n\r\n`
          ));
          chunks.push(await blobBytes(value));
          chunks.push(Buffer.from("\r\n"));
        } else {
          chunks.push(Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
          ));
        }
      }

      chunks.push(Buffer.from(`--${boundary}--\r\n`));
      payload = Buffer.concat(chunks);
      extraHeaders = {
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
        "Content-Length": /** @type {Buffer} */ (payload).length
      };
    }

    /* A length, because a browser sends one for a string body and this did
     * not.
     *
     * Without it Node sends the body chunked, and body-parser reads a chunked
     * body on a POST and *not* on a DELETE: req.body arrives undefined, the
     * server sees the field missing and refuses. So the one app path that
     * sends a body with a DELETE — erasing an archived document, which the
     * server makes you echo the filename back for — could not be driven from
     * here at all, and looked like a server that refuses a correct request.
     */
    if (typeof payload === "string") {
      extraHeaders = { ...extraHeaders, "Content-Length": Buffer.byteLength(payload) };
    }

    if (method !== "GET") {
      const body = await new Promise((resolve, reject) => {
        const parsed = new URL(target);
        const req = http.request({
          host: parsed.hostname,
          port: parsed.port,
          path: parsed.pathname + parsed.search,
          method,
          // Deliberately passes the client's headers through untouched. This
          // used to add Content-Type itself, which meant a caller that forgot
          // it still worked here and failed in a browser: express.json()
          // ignores a body that does not say it is JSON, so the server saw an
          // empty req.body and complained about a missing field.
          headers: {
            ...(options.headers || {}),
            ...extraHeaders,
            ...(cookieHeader() ? { Cookie: cookieHeader() } : {})
          }
        }, (res) => {
          let data = "";
          res.on("data", (c) => (data += c));
          res.on("end", () => {
            absorbCookies(res);
            resolve({ status: res.statusCode, body: data });
          });
        });
        req.on("error", (error) => reject(named(method, parsed.pathname, error)));
        if (payload) req.write(payload);
        req.end();
      });
      return makeResponse(body.status, body.body);
    }

    const parsed = new URL(target);
    const res = await get(parsed.pathname + parsed.search);
    return makeResponse(res.status, res.body);
  });

  // Sign in the way a browser does, before the app boots, so it comes up with a
  // real session. The seeded admin must replace its public password first.
  console.log("=== the harness signs in like a browser ===");
  {
    const login = await server.request("POST", "/api/auth/login",
      { username: SEED_USERNAME, password: SEED_PASSWORD });
    check("the seeded admin can sign in", login.status, 200);
    check("...and is required to change its password", login.body.user.mustChangePassword, true);
    absorbCookies({ headers: login.headers });

    const changed = await server.request("POST", "/api/auth/password",
      { currentPassword: SEED_PASSWORD, newPassword: TEST_PASSWORD },
      { Cookie: cookieHeader(), "X-CSRF-Token": login.body.csrfToken });
    check("the forced change succeeds", changed.status, 200);
    absorbCookies({ headers: changed.headers });
  }

  // The modules app.js is assembled from, in the order the page loads them,
  // and then app.js itself — which is evaluated below with the test handle
  // appended, so it has to stay separate from the rest.
  const appScripts = appScriptPaths(ROOT);
  const appModules = appScripts.slice(0, -1);
  const appEntry = appScripts[appScripts.length - 1];
  // markdown-core defines the render engine app.js delegates to; it has to be
  // in scope before app.js runs, exactly as the script tags on the page arrange.
  for (const file of coreScriptPaths(ROOT)) {
    loadScript(window, file);
  }

  // The theme, settled before anything paints — and the cycle app.js switches
  // it with, which lives here because the diagram page needs it too and loads
  // none of app.js.
  loadScript(window, path.join(ROOT, "js", "theme-boot.js"));

  // Block splitting for the visual editor, loaded before app.js as the page
  // loads it.
  loadScript(window, path.join(ROOT, "js", "visual-editor.js"));

  // And the flowchart model the diagram builder is made of, and the drawing it
  // puts on the screen, the same way.
  for (const file of modelScriptPaths(ROOT)) {
    loadScript(window, file);
  }
  loadScript(window, path.join(ROOT, "js", "diagram-icons.js"));
  for (const file of drawScriptPaths(ROOT)) {
    loadScript(window, file);
  }
  loadScript(window, path.join(ROOT, "js", "diagram-editor.js"));

  // The notebook Python controller, loaded before app.js the same way the page
  // loads it. jsdom has no Worker, but nothing here constructs one until a Run
  // button is pressed.
  loadScript(window, path.join(ROOT, "js", "notebook-runtime.js"));

  // Exporting, which the share page loads too and which app/export.js reaches
  // for as soon as app.js wires the button up.
  for (const file of ["export/paginate.js", "export/snapshot.js", "export/pdf.js", "export/formats.js", "export.js"]) {
    loadScript(window, path.join(ROOT, "js", file));
  }

  for (const file of appModules) loadScript(window, file);

  console.log("=== app.js evaluates against the real DOM ===");
  try {
    loadScript(window, appEntry);

    window.eval(`
      /* The handle the checks below drive the app through.
       *
       * Assembled from every namespace the page defines rather than from a
       * list kept here, so that moving a function from app.js into a module
       * of its own — which is a fact about the source tree — cannot quietly
       * empty a check. App goes on last: a name it still owns is the one the
       * app is really using.
       */
      ;window.__t = Object.assign(
        {},
        ...Object.keys(window).filter((key) => /^App[A-Z]/.test(key)).map((key) => window[key]),
        App
      );
    `);
    check("no exception on load", true, true);

    /* Every call a module makes into another one is answered.
     *
     * A module that has to reach something loaded after it names the module at
     * the call site — App.something() for app.js itself, AppPageEdit.x() for a
     * module. Until that name is on the other side's surface it is only a name,
     * and nothing checks it at load: the call fails when a person clicks the
     * thing, which is how "App.openContextMenu is not a function" reached a
     * green lint.
     *
     * Comments are stripped first: the prose in these files names App.x too.
     */
    const withoutComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
    const reaches = [...new Set(appModules
      .flatMap((file) => [...withoutComments(fs.readFileSync(file, "utf8")).matchAll(/\b(App[A-Za-z]*)\.([a-zA-Z_$][\w$]*)\s*\(/g)])
      .map(([, namespace, name]) => `${namespace}.${name}`))].sort();
    const unanswered = reaches.filter((call) => window.eval(`typeof ${call}`) === "undefined");
    check(`the ${reaches.length} calls into another module are all answered`, unanswered, []);
  } catch (error) {
    check(`no exception on load (${error.message})`, false, true);
    console.log(error.stack.split("\n").slice(0, 6).join("\n"));
    process.exit(1);
  }


  const doc = window.document;

  /* Wait for the tree, not for a stopwatch.
   *
   * This was a flat 1500ms "let the init fetches settle", which is the same
   * mistake as the editor's old sleeps: a ceiling that is generous on an idle
   * machine and not generous enough when twenty-two suites are running at
   * once. It failed exactly that way — folder groups on the page and not one
   * document row yet — and the checks below read the DOM without waiting for
   * anything, because they were written to start from a tree that is already
   * there.
   *
   * So the wait is for what the first of them looks at. A tree with rows in
   * it is the app having fetched the library, rendered it, and settled.
   */
  await waitUntil(() => doc.querySelectorAll(".tree-row-doc").length > 0);

  /* The checks themselves, in the files beside this one.
   *
   * Order matters: each leaves the app somewhere the next one starts from, the
   * same way a person using it would. What they share is the context built
   * above, handed over rather than reached for.
   *
   * session.js is last because it signs out and signs in as somebody else.
   * It puts the seeded admin back before it finishes, but anything after it
   * would be running against whatever the last check happened to leave.
   */
  const ctx = {
    check, waitUntil, waitForIt, get, server, window, doc, ROOT, fs, path,
    cookieHeader, absorbCookies, objectUrls, execCommands, execCommandCalls, clipboardWrites,
    blobBytes, renderOneBlock, escape, clientSource, styleSource, coreSource,
    /* Everything the page logged as an error, which the last check in this
     * suite expects to be empty. A section that makes the app log one on
     * purpose asserts it and takes it off this list.
     */
    consoleErrors
  };

  await require("./dom/tree.js")(ctx);
  await require("./dom/chrome.js")(ctx);
  await require("./dom/page-editor.js")(ctx);
  await require("./dom/editing.js")(ctx);
  await require("./dom/links-and-roles.js")(ctx);
  await require("./dom/share-page.js")(ctx);
  await require("./dom/jump.js")(ctx);
  await require("./dom/folders.js")(ctx);
  await require("./dom/accounts.js")(ctx);
  await require("./dom/sharing.js")(ctx);
  await require("./dom/discarding.js")(ctx);
  await require("./dom/stepping.js")(ctx);
  await require("./dom/shell-wiring.js")(ctx);
  await require("./dom/running.js")(ctx);
  await require("./dom/dragging.js")(ctx);
  await require("./dom/linking.js")(ctx);
  await require("./dom/saving.js")(ctx);
  await require("./dom/editor-surface.js")(ctx);
  await require("./dom/reading.js")(ctx);
  await require("./dom/account-menu.js")(ctx);
  await require("./dom/sidebar.js")(ctx);
  await require("./dom/uploading.js")(ctx);
  await require("./dom/page-editing.js")(ctx);
  await require("./dom/session.js")(ctx);

  console.log("=== console output ===");
  const realErrors = consoleErrors.filter((e) => !/Could not parse CSS|Not implemented/.test(e));
  check("no errors logged during load", realErrors, []);
  /* And which request, if one of them was a 500. The page logs the server's
   * own sentence, which says nothing about what was asked for.
   *
   * The server's own log goes out with it. A 500 here has twice been a thing
   * that happened once under a full parallel run and never again on demand,
   * and both times the only evidence was a URL — while the server had written
   * the stack to its stderr, in a sibling process, where nothing was reading
   * it. Printed only when something failed, so a passing run stays quiet.
   */
  if (serverFailures.length > 0) {
    const said = server.log()
      .split("\n")
      .filter((line) => /ERROR|Error|at /.test(line))
      .slice(-25);
    console.log("  the server's own account of it:");
    for (const line of said) {
      console.log(`    ${line}`);
    }
  }

  check("...and nothing the page asked for answered with a 500", serverFailures, []);
}
