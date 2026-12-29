// The pointer that shows the user where the Agent acts: drawn for its clicks in a visible tab only, never in the way.
// PI_CONTROL_CHROME_BROWSER must be a browser that loads unpacked extensions, such as Chrome for Testing.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const browser = process.env.PI_CONTROL_CHROME_BROWSER;
if (!browser || !existsSync(browser)) { console.log("SKIP: set PI_CONTROL_CHROME_BROWSER"); process.exit(0); }
const root = fileURLToPath(new URL("..", import.meta.url));
const temp = mkdtempSync(join(tmpdir(), "pi-agent-pointer-"));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const site = createServer((_request, response) => {
  response.setHeader("content-type", "text/html");
  // Strict policies: the pointer must need neither inline style nor script of the page.
  response.setHeader("content-security-policy", "default-src 'none'; script-src 'unsafe-inline'; require-trusted-types-for 'script'");
  response.end(`<!doctype html><title>Pointer</title><h1>Pointer page</h1><p>Some text to read.</p>
<button id="a">First</button> <button id="b">Second</button> <input id="f" aria-label="Name"> <button id="m">Menu</button> <dialog id="d"><button id="in">In dialog</button></dialog>
<script>window.log=[];for(const t of["click","mousemove","focus","blur"])addEventListener(t,e=>log.push(t+":"+(e.target.id||"page")),true);
document.getElementById("b").onclick=()=>document.getElementById("d").showModal();
document.getElementById("m").onmousedown=()=>requestAnimationFrame(()=>log.push("menu"));</script>`);
});
const port = await new Promise((resolve) => site.listen(0, "127.0.0.1", () => resolve(site.address().port)));
const bridgePort = await new Promise((resolve) => { const probe = createServer().listen(0, "127.0.0.1", () => { const free = probe.address().port; probe.close(() => resolve(free)); }); });
const extension = join(temp, "extension"), tokenFile = join(temp, "token");
cpSync(process.env.PI_CONTROL_CHROME_EXTENSION || join(root, "extension"), extension, { recursive: true });
for (const name of ["background.js", "manifest.json"]) writeFileSync(join(extension, name), readFileSync(join(extension, name), "utf8").replaceAll("127.0.0.1:17318", `127.0.0.1:${bridgePort}`));
const children = [spawn(process.execPath, [join(root, "bridge/server.mjs"), "--port", String(bridgePort), "--token-file", tokenFile, "--started-by", "pi"], { stdio: "ignore" })];
let socket;
try {
  for (let i = 0; i < 50 && !existsSync(tokenFile); i += 1) await sleep(100);
  children.push(spawn(browser, [`--user-data-dir=${join(temp, "profile")}`, `--disable-extensions-except=${extension}`, `--load-extension=${extension}`, "--no-first-run", "--no-default-browser-check", `http://127.0.0.1:${port}/`], { stdio: "ignore" }));
  for (let i = 0; i < 120; i += 1) {
    const health = await fetch(`http://127.0.0.1:${bridgePort}/health`).then((response) => response.json(), () => undefined);
    if (health?.extensionConnected) break;
    await sleep(250);
  }
  await sleep(800);
  socket = new WebSocket(`ws://127.0.0.1:${bridgePort}/ws?role=pi&token=${encodeURIComponent(readFileSync(tokenFile, "utf8").trim())}`);
  await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  let sequence = 0;
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const id = `p${++sequence}`;
    const timer = setTimeout(() => reject(new Error(`timeout: ${method}`)), 15_000);
    const answer = (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type !== "response" || message.id !== id) return;
      clearTimeout(timer);
      socket.off("message", answer);
      if (message.error) reject(Object.assign(new Error(message.error.message), message.error)); else resolve(message.result);
    };
    socket.on("message", answer);
    socket.send(JSON.stringify({ type: "request", id, method, params: { sessionId: "pointer", ...params } }));
  });
  const { tab } = await request("new_tab", { url: `http://127.0.0.1:${port}/`, wait: true, active: true });
  const on = { tabId: tab.id };
  const evaluate = async (expression) => { const { result } = await request("evaluate", { ...on, expression }); return result.result?.value ?? result.value; };
  // Where the pointer is, or null when there is none.
  const pointer = async () => JSON.parse(await evaluate(`(()=>{const r=document.querySelector("pi-agent-pointer")?.getBoundingClientRect();return JSON.stringify(r?[Math.round(r.x),Math.round(r.y)]:null)})()`));
  const middle = async (id) => JSON.parse(await evaluate(`(()=>{const r=document.getElementById("${id}").getBoundingClientRect();return JSON.stringify([Math.round(r.x+r.width/2),Math.round(r.y+r.height/2)])})()`));
  const near = (actual, expected, what) => assert.ok(actual && Math.abs(actual[0] - expected[0]) <= 1 && Math.abs(actual[1] - expected[1]) <= 1, `${what}: ${JSON.stringify(actual)} is not ${JSON.stringify(expected)}`);

  assert.equal(await pointer(), null, "nothing is drawn before the Agent acts");
  await request("interaction", { ...on, operation: "click", selector: "#a" });
  near(await pointer(), await middle("a"), "click by selector");
  if (process.env.PAUSE) { console.log("PAUSE"); await sleep(Number(process.env.PAUSE)); await request("interaction", { ...on, operation: "click", selector: "#a" }); }
  // Not in the way: no focus, no click, nothing to read, nothing at its place.
  const [x, y] = await middle("a");
  assert.equal(await evaluate(`document.elementFromPoint(${x},${y}).id`), "a");
  assert.equal(await evaluate("document.activeElement.tagName + document.body.innerText.includes('pointer agent')"), "BUTTONfalse", "the click moves the focus, as a mouse does");
  assert.equal(await evaluate("log.filter(e=>!e.includes(':a')).join()"), "");
  const read = JSON.stringify(await request("snapshot", { ...on, pageMap: true }));
  assert.ok(!/pi-agent-pointer/i.test(read), "the Agent does not read its own pointer");

  await request("screenshot", on);
  assert.equal(await pointer(), null, "a screenshot shows the page alone");
  await evaluate(`document.getElementById("b").click()`);
  near(await pointer(), await middle("b"), "click of an evaluated script");
  await request("locator", { ...on, action: "click", locator: { selector: "#in" } });
  near(await pointer(), await middle("in"), "click in a dialog");
  assert.equal(await evaluate(`document.querySelector("pi-agent-pointer").matches(":popover-open") && document.getElementById("d").open`), true, "above the dialog, which stays open");
  await request("cua", { ...on, action: "click", x: 200, y: 150 });
  near(await pointer(), [200, 150], "click at a point");
  await evaluate(`document.getElementById("d").close()`);
  await sleep(3000);
  assert.equal(await pointer(), null, "it goes away by itself");
  // A click the page makes on its own, while no action runs, moves nothing.
  await evaluate(`void setTimeout(()=>document.getElementById("a").click(),400)`);
  await sleep(700);
  assert.equal(await pointer(), null, "clicks of the page itself draw nothing");

  const other = await request("new_tab", { url: `http://127.0.0.1:${port}/`, wait: true, active: false });
  await request("interaction", { tabId: other.tab.id, operation: "click", selector: "#a" });
  const { result } = await request("evaluate", { tabId: other.tab.id, expression: `log.includes("click:a") + "/" + document.querySelectorAll("pi-agent-pointer").length` });
  assert.equal(result.result?.value ?? result.value, "true/0", "a tab in the background is clicked and left as it is");
  // Many menus open on the press and with the next frame; a tab nobody sees drew none.
  const menu = async (target) => {
    await request("evaluate", { tabId: other.tab.id, expression: `log.length=0;document.getElementById("f").focus()` });
    await request("interaction", { tabId: other.tab.id, operation: "click", ...target });
    await sleep(300);
    const seen = await request("evaluate", { tabId: other.tab.id, expression: `log.filter((e)=>e==="menu").length+"/"+document.activeElement.id` });
    return seen.result.result?.value ?? seen.result.value;
  };
  assert.equal(await menu({ selector: "#m" }), "1/m", "a menu opens in the background and the field loses the focus");
  assert.equal(await menu({ target: { role: "button", name: "Menu" } }), "1/m", "the same by role and name");
  // Input at a point: Chrome dropped the clicks of such a tab and never finished a wheel turn, so the call hung.
  const still = await request("cua", { tabId: other.tab.id, action: "scroll", x: 200, y: 200, deltaY: 100 });
  assert.equal(still.result.scrolled, false, "a scroll that moves nothing says so");
  const place = JSON.parse((await request("evaluate", { tabId: other.tab.id, expression: `log.length=0;(()=>{const r=document.getElementById("a").getBoundingClientRect();return JSON.stringify([r.x+5,r.y+5])})()` })).result.result.value);
  await request("cua", { tabId: other.tab.id, action: "click", x: place[0], y: place[1] });
  const clicked = await request("evaluate", { tabId: other.tab.id, expression: `log.includes("click:a")` });
  assert.equal(clicked.result.result?.value ?? clicked.result.value, true, "a click at a point reaches a tab in the background");
  // The first thing done to a tab nobody has looked at: a click before its first frame was lost, 6 times in 8.
  for (let i = 0; i < 4; i += 1) {
    const unseen = { tabId: (await request("new_tab", { url: `http://127.0.0.1:${port}/`, wait: true, active: false })).tab.id };
    await request("cua", { ...unseen, action: "click", x: place[0], y: place[1] });
    const got = await request("evaluate", { ...unseen, expression: `log.filter((e)=>e==="click:a").length` });
    assert.equal(got.result.result?.value ?? got.result.value, 1, `the first click in a new background tab, ${i + 1}`);
    await request("close_tab", unseen);
  }
  console.log("PASS: agent pointer");
} finally {
  socket?.close();
  for (const child of children.reverse()) child.kill();
  await sleep(500);
  rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  site.close();
}
process.exit(process.exitCode ?? 0);
