import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { readPublicCatalogBaseline } from './stage-public-catalog.mjs';

const repository = 'felixkfm90/iucn-species-data';
const minutes = 60_000;
const pollInterval = 30_000;
const retryableConclusions = new Set(['failure', 'timed_out']);

async function publishedDigest(readPublic) {
  try { return await readPublic(); }
  catch { return null; }
}

function checkedRuns(rows, commit) {
  assert.ok(Array.isArray(rows), 'GitHub liefert keine überprüfbare Liste von Pages-Läufen.');
  const ids = new Set();
  for (const row of rows) {
    assert.ok(row?.head_sha === commit && row.head_branch === 'main'
      && Number.isSafeInteger(row.id) && row.id > 0 && !ids.has(row.id)
      && Number.isSafeInteger(row.run_attempt) && row.run_attempt >= 1
      && typeof row.status === 'string' && row.status.length > 0
      && (row.status !== 'completed' || typeof row.conclusion === 'string'),
    'GitHub liefert einen nicht eindeutig zugeordneten Pages-Lauf.');
    ids.add(row.id);
  }
  return rows;
}

export async function deployPublicCatalog({
  commit, catalogSha256, api, readPublic, wait = pause, now = Date.now, log = () => {},
}) {
  assert.match(commit, /^[0-9a-f]{40}$/u);
  assert.match(catalogSha256, /^[0-9a-f]{64}$/u);
  if (await publishedDigest(readPublic) === catalogSha256) return { status: 'already-published' };

  const deadline = now() + 165 * minutes;
  const observed = new Map();
  let dispatchInProgress;
  while (now() < deadline) {
    for (const row of checkedRuns(await api.pagesRuns(commit), commit)) {
      const known = observed.get(row.id);
      if (!known || row.run_attempt > known.run_attempt
        || row.run_attempt === known.run_attempt && known.status !== 'completed') observed.set(row.id, row);
    }
    const runs = [...observed.values()].sort((a, b) => b.id - a.id);
    const successful = runs.find(row => row.status === 'completed' && row.conclusion === 'success');
    if (successful) {
      const confirmationDeadline = Math.min(deadline, now() + 5 * minutes);
      do {
        if (await publishedDigest(readPublic) === catalogSha256) return { status: 'published', runId: successful.id };
        await wait(pollInterval);
      } while (now() < confirmationDeadline);
      throw new Error('Pages meldet Erfolg. Der erwartete öffentliche Katalog ließ sich anschließend nicht bestätigen.');
    }
    if (dispatchInProgress) {
      if (runs.some(row => !dispatchInProgress.knownIds.has(row.id))) dispatchInProgress = undefined;
      else {
        if (now() >= dispatchInProgress.visibleBy) throw new Error('Der gestartete Pages-Lauf ist nicht eindeutig sichtbar. GitHub-Lauf prüfen.');
        await wait(pollInterval);
        continue;
      }
    }
    if (runs.every(row => row.status === 'completed')) {
      const last = runs[0];
      if (last && await publishedDigest(readPublic) === catalogSha256) return { status: 'already-published' };
      if (last && (!retryableConclusions.has(last.conclusion) || runs.reduce((attempts, row) => attempts + row.run_attempt, 0) >= 2)) {
        throw new Error('Pages-Lauf ' + last.id + ' meldet ' + last.conclusion + '. Die Katalogausgabe ist damit nicht bestätigt.');
      }
      if (await api.mainCommit() !== commit) throw new Error('main ist inzwischen weiter. Verwende den Pages-Lauf für den aktuellen Commit.');
      dispatchInProgress = { knownIds: new Set(runs.map(row => row.id)), visibleBy: now() + 3 * minutes };
      log(last ? 'Wiederhole Pages nach dem fehlgeschlagenen Lauf ' + last.id + '.' : 'Starte Pages für den geprüften Katalogcommit.');
      try { await api.dispatch(commit); }
      catch { log('Der Status des Startaufrufs ist unklar. Ich suche nach dem Lauf, bevor ich weitere Schritte ausführe.'); }
    }
    await wait(pollInterval);
  }
  throw new Error('Wartezeit für den Pages-Lauf abgelaufen. GitHub-Lauf und öffentliche Ausgabe prüfen.');
}

function githubApi(token) {
  assert.ok(typeof token === 'string' && token.length > 0, 'Das Workflow-Token fehlt.');
  const repoUrl = new URL('https://api.github.com/repos/' + repository + '/');
  const workflows = 'actions/workflows/pages.yml/';
  async function request(endpoint, { method = 'GET', body } = {}) {
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await fetch(new URL(endpoint, repoUrl), {
          method, redirect: 'error', signal: AbortSignal.timeout(12_000), body,
          headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json', 'X-GitHub-Api-Version': '2022-11-28' },
        });
        if (response.ok) return method === 'GET' ? await response.json() : undefined;
        await response.body?.cancel();
        if (method !== 'GET' || attempt === 3 || (response.status < 500 && response.status !== 429)) {
          throw new Error('GitHub-API HTTP ' + response.status + '.');
        }
      } catch (error) {
        if (method !== 'GET' || attempt === 3 || !(error instanceof TypeError || error.name === 'TimeoutError')) throw error;
      }
      await pause(1500 * attempt);
    }
  }
  return {
    async mainCommit() {
      const value = await request('git/ref/heads/main');
      assert.match(value.object.sha, /^[0-9a-f]{40}$/u);
      return value.object.sha;
    },
    async pagesRuns(commit) {
      const { workflow_runs, total_count } = await request(workflows + 'runs?branch=main&head_sha=' + commit + '&per_page=100');
      assert.ok(Number.isSafeInteger(total_count) && Array.isArray(workflow_runs) && total_count === workflow_runs.length,
        'Die Pages-Läufe lassen sich nicht vollständig nachweisen.');
      return workflow_runs;
    },
    dispatch(commit) {
      return request(workflows + 'dispatches', { method: 'POST', body: JSON.stringify({ ref: 'main', inputs: { catalog_commit: commit } }) });
    },
  };
}

if (import.meta.main) {
  const { GITHUB_REPOSITORY, GITHUB_STEP_SUMMARY, GH_TOKEN, CATALOG_COMMIT, CATALOG_SHA256 } = process.env;
  assert.equal(GITHUB_REPOSITORY, repository);
  try {
    const result = await deployPublicCatalog({
      commit: CATALOG_COMMIT, catalogSha256: CATALOG_SHA256,
      api: githubApi(GH_TOKEN),
      readPublic: async () => {
        const release = await readPublicCatalogBaseline({ fetchImpl: (url, options) => fetch(url, { ...options, cache: 'no-store' }) });
        return release.source === 'published' ? release.sha256 : null;
      },
      log: console.log,
    });
    const link = result.runId ? ' · [Pages-Lauf](https://github.com/' + repository + '/actions/runs/' + result.runId + ')' : '';
    appendFileSync(GITHUB_STEP_SUMMARY, 'Öffentlicher App-Katalog geprüft · ' + CATALOG_SHA256 + link + '\n');
  } catch (error) {
    appendFileSync(GITHUB_STEP_SUMMARY, 'Die öffentliche Katalogausgabe konnte nicht bestätigt werden.\n');
    throw error;
  }
}
