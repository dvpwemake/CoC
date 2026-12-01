/* node scripts/test_editor_publish.js — the editor publishes an editorial as ONE commit built from main. */
const assert = require("assert");
const fs = require("fs");
const path = require("path");

let n = 0;
function check(cond, msg) {
  assert.ok(cond, msg);
  n += 1;
}
const root = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(root, "editor.html"), "utf8");
const client = fs.readFileSync(path.join(__dirname, "github-publish-client.js"), "utf8");
const fn = html.slice(html.indexOf("async function publishEditorialToGitHub"), html.indexOf("// Expose handlers for inline onclick="));

check(/CocGitHubPublish\.commitFiles\(/.test(fn) && !/putFile\(/.test(fn), "an editorial publish is one commit (one Pages deploy), not one commit per file");
check(/read\('data\/editorial\.json'\)/.test(fn) && /read\('data\/archive\.json'\)/.test(fn) && /read\('index\.html'\)/.test(fn), "the store, archive and index are read from main at that commit");
check(!/ensureEditorialLoaded\(true\)/.test(fn) && /storeFromFile\(JSON\.parse\(await read/.test(fn), "the store is not the copy the site served (Pages lags a publish)");
check((html.match(/function storeFromFile\(/g) || []).length === 1 && /ED=storeFromFile\(file,/.test(html), "one rule merges local drafts, used by the loader and the publish");
check(/e\.status===401\|\|e\.status===403/.test(fn) && !/Bad credentials\|401\|403/.test(fn), "a rejected token is told by the HTTP status, not by digits in the message");

const commitFn = client.slice(client.indexOf("async function commitFiles"), client.indexOf("async function dispatchWorkflow"));
check(/build\(\(path\) => readAt\(path, head\)\)/.test(commitFn), "files are built from the head the commit sits on");
check(/e\.status !== 422 && e\.status !== 409/.test(commitFn), "if main moved, the files are built again from the new main");
check(/vnd\.github\.raw\+json/.test(client), "files are read raw (archive.json is near the 1 MB JSON read limit)");
check((client.match(/cache: 'no-store'/g) || []).length === 2, "every GitHub read skips the browser cache (GitHub sends max-age=60)");
check(/err\.status = res\.status/.test(client), "client errors carry the HTTP status");
check(/github-publish-client\.js\?v=/.test(html), "the editor loads a versioned client, so a cached old client is not paired with the new editor");

console.log("editor-publish tests ok " + n);
