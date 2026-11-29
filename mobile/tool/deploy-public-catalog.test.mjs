import assert from 'node:assert/strict';
import test from 'node:test';
import { deployPublicCatalog } from './deploy-public-catalog.mjs';

const commit = '1'.repeat(40);
const nextCommit = '2'.repeat(40);
const catalogSha256 = 'a'.repeat(64);
const previousSha256 = 'b'.repeat(64);

function run(id, status = 'completed', conclusion = 'success') {
  return { id, status, conclusion, head_sha: commit, head_branch: 'main', run_attempt: 1 };
}

function fixture() {
  const state = {
    time: 0,
    main: commit,
    runs: [],
    publicSha: previousSha256,
    publicReads: 0,
    waits: [],
    dispatched: [],
    onDispatch: undefined,
    onWait: undefined,
    onReadPublic: undefined,
  };
  const deploy = () => deployPublicCatalog({
    commit,
    catalogSha256,
    api: {
      async mainCommit() { return state.main; },
      async pagesRuns(sha) {
        assert.equal(sha, commit);
        return structuredClone(state.runs);
      },
      async dispatch(sha) {
        assert.equal(sha, commit);
        state.dispatched.push(sha);
        assert.ok(state.onDispatch, 'Kein neuer Pages-Lauf erwartet.');
        await state.onDispatch();
      },
    },
    async readPublic() {
      state.publicReads++;
      await state.onReadPublic?.();
      return state.publicSha;
    },
    now: () => state.time,
    async wait(ms) {
      assert.ok(Number.isFinite(ms) && ms > 0);
      assert.ok(state.waits.length < 500, 'Die Beobachtung braucht eine Zeitgrenze.');
      state.waits.push(ms);
      state.time += ms;
      await state.onWait?.();
    },
    log() {},
  });
  return { state, deploy };
}

test('eine bereits ausgelieferte Katalogfassung startet keinen weiteren Pages-Lauf', async () => {
  const { state, deploy } = fixture();
  state.publicSha = catalogSha256;
  assert.equal((await deploy()).status, 'already-published');
  assert.deepEqual(state.dispatched, []);
  assert.ok(state.publicReads > 0);
});

test('ein neuer Pages-Lauf wartet auf den genauen öffentlichen Katalog', async () => {
  const { state, deploy } = fixture();
  state.onDispatch = () => { state.runs = [run(10)]; };
  state.onWait = () => { state.publicSha = catalogSha256; };
  state.onReadPublic = () => {
    if (state.publicReads === 2) throw new Error('Öffentliche Ausgabe vorübergehend nicht erreichbar');
  };
  const result = await deploy();
  assert.equal(result.status, 'published');
  assert.equal(result.runId, 10);
  assert.deepEqual(state.dispatched, [commit]);
  assert.ok(state.waits.length > 0);
  assert.equal(state.publicSha, catalogSha256);
});

test('ein bereits laufender Pages-Lauf wird weiter beobachtet', async () => {
  const { state, deploy } = fixture();
  state.runs = [run(20, 'in_progress', null)];
  state.onWait = () => {
    state.runs = [run(20)];
    state.publicSha = catalogSha256;
  };
  assert.equal((await deploy()).runId, 20);
  assert.deepEqual(state.dispatched, []);
  assert.ok(state.waits.length > 0);
});

test('ein beobachteter Pages-Lauf bleibt bei einer vorübergehend leeren Statusliste gebunden', async () => {
  const { state, deploy } = fixture();
  state.runs = [run(22, 'in_progress', null)];
  state.onWait = () => {
    if (state.waits.length === 1) state.runs = [];
    if (state.waits.length === 2) {
      state.runs = [run(22)];
      state.publicSha = catalogSha256;
    }
  };
  assert.equal((await deploy()).runId, 22);
  assert.deepEqual(state.dispatched, []);
});

test('ein akzeptierter Start mit unklarer Antwort wird auch bei verspäteter Anzeige nicht verdoppelt', async () => {
  const { state, deploy } = fixture();
  state.onDispatch = () => { throw new Error('Antwort nach Absenden abgebrochen'); };
  state.onWait = () => {
    if (state.waits.length === 2) state.runs = [run(25, 'queued', null)];
    if (state.waits.length === 3) {
      state.runs = [run(25)];
      state.publicSha = catalogSha256;
    }
  };
  assert.equal((await deploy()).runId, 25);
  assert.deepEqual(state.dispatched, [commit]);
  assert.ok(state.waits.length >= 3);
});

test('ein unklarer Start ohne sichtbaren Lauf wird nach Ablauf der Beobachtung gemeldet', async () => {
  const { state, deploy } = fixture();
  state.onDispatch = () => { throw new Error('Antwort nach Absenden abgebrochen'); };
  await assert.rejects(deploy());
  assert.deepEqual(state.dispatched, [commit]);
  assert.ok(state.time > 0 && state.time <= 4 * 60 * 1000);
});

test('nach einem fehlgeschlagenen Lauf wird dieselbe Fassung genau einmal wiederholt', async () => {
  const { state, deploy } = fixture();
  state.onDispatch = () => {
    if (state.dispatched.length === 1) {
      state.runs = [run(30, 'completed', 'failure')];
      return;
    }
    state.runs.unshift(run(31));
    state.publicSha = catalogSha256;
  };
  assert.equal((await deploy()).runId, 31);
  assert.deepEqual(state.dispatched, [commit, commit]);
});

test('zwei gescheiterte Pages-Läufe lösen keinen dritten Start aus', async () => {
  const { state, deploy } = fixture();
  state.onDispatch = () => { state.runs.unshift(run(40 + state.dispatched.length, 'completed', 'timed_out')); };
  await assert.rejects(deploy());
  assert.deepEqual(state.dispatched, [commit, commit]);
});

test('das Versuchslimit berücksichtigt bereits wiederholte GitHub-Läufe', async () => {
  const { state, deploy } = fixture();
  state.runs = [{ ...run(45, 'completed', 'failure'), run_attempt: 2 }];
  await assert.rejects(deploy());
  assert.deepEqual(state.dispatched, []);
});

test('ein bereits bestätigter öffentlicher Katalog braucht nach einem gemeldeten Lauf-Fehler keine Wiederholung', async () => {
  const { state, deploy } = fixture();
  state.runs = [run(47, 'completed', 'failure')];
  state.onReadPublic = () => {
    if (state.publicReads === 2) state.publicSha = catalogSha256;
  };
  assert.equal((await deploy()).status, 'already-published');
  assert.deepEqual(state.dispatched, []);
});

test('ein abgebrochener Pages-Lauf wird nicht automatisch wiederholt', async () => {
  const { state, deploy } = fixture();
  state.runs = [run(50, 'completed', 'cancelled')];
  await assert.rejects(deploy());
  assert.deepEqual(state.dispatched, []);
});

test('ein neuerer Hauptzweig sperrt den Start der zuvor geprüften Fassung', async () => {
  const { state, deploy } = fixture();
  state.main = nextCommit;
  await assert.rejects(deploy());
  assert.deepEqual(state.dispatched, []);
});

test('vor dem zweiten Start wird der Hauptzweig erneut geprüft', async () => {
  const { state, deploy } = fixture();
  state.onDispatch = () => {
    state.runs = [run(60, 'completed', 'failure')];
    state.main = nextCommit;
  };
  await assert.rejects(deploy());
  assert.deepEqual(state.dispatched, [commit]);
});

test('ein erfolgreicher Lauf mit abweichendem öffentlichem Katalog endet nach dem Prüflimit', async () => {
  const { state, deploy } = fixture();
  state.runs = [run(70)];
  await assert.rejects(deploy());
  assert.deepEqual(state.dispatched, []);
  assert.ok(state.publicReads > 1);
  assert.ok(state.time > 0 && state.time <= 6 * 60 * 1000);
});

test('nur Pages-Läufe für den geprüften Commit auf main zählen als Nachweis', async (t) => {
  for (const other of [{ head_sha: nextCommit }, { head_branch: 'anderer-zweig' }]) {
    await t.test(Object.keys(other)[0], async () => {
      const { state, deploy } = fixture();
      state.runs = [{ ...run(80), ...other }];
      state.onReadPublic = () => {
        if (state.publicReads === 2) state.publicSha = catalogSha256;
      };
      await assert.rejects(deploy());
      assert.deepEqual(state.dispatched, []);
      assert.equal(state.publicReads, 1);
    });
  }
});
