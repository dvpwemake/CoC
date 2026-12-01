'use strict';
/**
 * Browser-safe GitHub helpers for the editor. The same file runs on Fourth Wave (dvpwemake/4Wcoffee);
 * only OWNER, REPO and TOKEN_KEY differ (CoC also keeps the two EMBEDDED_* injectors).
 * commitFiles publishes several files as one commit.
 * Reads use cache "no-store": GitHub sends max-age=60, and a cached read builds on an old main.
 * An error carries the HTTP status, so a rejected token is told by 401/403, not by digits in the text.
 * Token stays in sessionStorage only (never committed).
 */
(function (root) {
  const OWNER = 'dvpwemake';
  const REPO = 'CoC';
  const BRANCH = 'main';
  const TOKEN_KEY = 'coc_gh_publish_token';

  function getToken() {
    try {
      return sessionStorage.getItem(TOKEN_KEY) || '';
    } catch (e) {
      return '';
    }
  }
  function setToken(t) {
    try {
      if (t) sessionStorage.setItem(TOKEN_KEY, t);
      else sessionStorage.removeItem(TOKEN_KEY);
    } catch (e) { /* ignore */ }
  }

  async function api(path, opts) {
    opts = opts || {};
    const token = opts.token || getToken();
    if (!token) throw new Error('GitHub token required (repo scope). Enter once when publishing.');
    const res = await fetch('https://api.github.com' + path, {
      method: opts.method || 'GET',
      cache: 'no-store',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + token,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(opts.body ? { 'Content-Type': 'application/json' } : {})
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (e) {
      data = { raw: text };
    }
    if (!res.ok) {
      const msg = (data && (data.message || data.error)) || res.statusText || 'GitHub API error';
      const err = new Error(msg + (data && data.errors ? ' · ' + JSON.stringify(data.errors) : ''));
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function b64EncodeUtf8(str) {
    // Unicode-safe base64
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    bytes.forEach((b) => {
      bin += String.fromCharCode(b);
    });
    return btoa(bin);
  }

  function b64DecodeUtf8(b64) {
    const bin = atob(b64.replace(/\n/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  async function getFile(path) {
    const data = await api(
      '/repos/' + OWNER + '/' + REPO + '/contents/' + encodeURI(path) + '?ref=' + encodeURIComponent(BRANCH)
    );
    if (!data || !data.content) throw new Error('Empty content for ' + path);
    return { sha: data.sha, text: b64DecodeUtf8(data.content), path };
  }

  async function putFile(path, text, sha, message) {
    return api('/repos/' + OWNER + '/' + REPO + '/contents/' + encodeURI(path), {
      method: 'PUT',
      body: {
        message: message,
        content: b64EncodeUtf8(text),
        branch: BRANCH,
        sha: sha
      }
    });
  }

  /**
   * Inject slim EMBEDDED_EDITORIAL into index.html source.
   */
  function injectEmbeddedEditorial(html, ed) {
    const slim = Object.assign({}, ed);
    delete slim.headlines;
    if (slim.paragraphs && slim.paragraphs.length) delete slim.body;
    const payload = 'const EMBEDDED_EDITORIAL = ' + JSON.stringify(slim, null, 2) + ';';
    const re = /const\s+EMBEDDED_EDITORIAL\s*=\s*\{[\s\S]*?\n\};/m;
    if (re.test(html)) return html.replace(re, () => payload);
    if (/const\s+EMBEDDED_DATA\s*=/.test(html)) {
      return html.replace(/const\s+EMBEDDED_DATA\s*=/, payload + '\n\nconst EMBEDDED_DATA =');
    }
    throw new Error('Could not find EMBEDDED_EDITORIAL in index.html');
  }

  /**
   * Inject latest batch into EMBEDDED_DATA (optional, when archive head changes).
   */
  function injectEmbeddedDataHead(html, headBatch) {
    const marker = 'const EMBEDDED_DATA = ';
    const start = html.indexOf(marker);
    if (start < 0) return html;
    const sub = html.slice(start + marker.length);
    let depth = 0;
    let end = -1;
    for (let i = 0; i < sub.length; i++) {
      if (sub[i] === '[') depth++;
      else if (sub[i] === ']') {
        depth--;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    if (end < 0) return html;
    const next = JSON.stringify([headBatch], null, 2);
    return html.slice(0, start + marker.length) + next + html.slice(start + marker.length + end);
  }

  /**
   * One file's text at a commit, as raw bytes (no base64, no 1 MB JSON limit). Throws with
   * err.status 404 when the file is not there.
   */
  async function readAt(path, ref) {
    const token = getToken();
    if (!token) throw new Error('GitHub token required (repo scope). Enter once when publishing.');
    const res = await fetch(
      'https://api.github.com/repos/' + OWNER + '/' + REPO + '/contents/' + encodeURI(path) + '?ref=' + encodeURIComponent(ref),
      {
        cache: 'no-store',
        headers: {
          Accept: 'application/vnd.github.raw+json',
          Authorization: 'Bearer ' + token,
          'X-GitHub-Api-Version': '2022-11-28'
        }
      }
    );
    const text = await res.text();
    if (!res.ok) {
      const err = new Error('Could not read ' + path + ' (' + res.status + ')');
      err.status = res.status;
      throw err;
    }
    return text;
  }

  /**
   * Several files in ONE commit (Git Data API): read main, build the files from main as it is at
   * that commit, write one tree and one commit, move main forward. One commit is one Pages deploy,
   * and the site never shows half a publish. If main moved in the meantime (a scan, another
   * publish), GitHub refuses the move and the files are built again from the new main.
   * build(read) returns { path: text } or null to stop; read(path) is the file's text at that commit.
   */
  async function commitFiles(build, message, tries) {
    const repo = '/repos/' + OWNER + '/' + REPO;
    let last = null;
    for (let i = 0; i < (tries || 3); i++) {
      const ref = await api(repo + '/git/ref/heads/' + BRANCH);
      const head = ref.object.sha;
      const parent = await api(repo + '/git/commits/' + head);
      const files = await build((path) => readAt(path, head));
      if (!files) return null;
      const tree = await api(repo + '/git/trees', {
        method: 'POST',
        body: {
          base_tree: parent.tree.sha,
          tree: Object.keys(files).map((p) => ({ path: p, mode: '100644', type: 'blob', content: files[p] }))
        }
      });
      const made = await api(repo + '/git/commits', {
        method: 'POST',
        body: { message: message, tree: tree.sha, parents: [head] }
      });
      try {
        await api(repo + '/git/refs/heads/' + BRANCH, { method: 'PATCH', body: { sha: made.sha } });
        return made.sha;
      } catch (e) {
        if (e.status !== 422 && e.status !== 409) throw e;
        last = e;
      }
    }
    throw last || new Error('main kept moving. Publish again.');
  }

  async function dispatchWorkflow(workflow, inputs) {
    return api(
      '/repos/' + OWNER + '/' + REPO + '/actions/workflows/' + encodeURIComponent(workflow) + '/dispatches',
      { method: 'POST', body: { ref: BRANCH, inputs: inputs || {} } }
    );
  }

  async function workflowRuns(workflow) {
    return api(
      '/repos/' + OWNER + '/' + REPO + '/actions/workflows/' + encodeURIComponent(workflow) + '/runs?per_page=5'
    );
  }

  root.CocGitHubPublish = {
    OWNER,
    REPO,
    BRANCH,
    TOKEN_KEY,
    getToken,
    setToken,
    getFile,
    putFile,
    readAt,
    commitFiles,
    dispatchWorkflow,
    workflowRuns,
    injectEmbeddedEditorial,
    injectEmbeddedDataHead,
    b64EncodeUtf8,
    b64DecodeUtf8
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
