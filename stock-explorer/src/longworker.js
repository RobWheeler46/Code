// Runs the long history report on its own thread, so a minute of arithmetic never holds up the web server.
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { computeLong } from './longrun.js';

const db = new DatabaseSync(workerData.dbPath);
try { parentPort.postMessage({ ok: true, result: computeLong(db, { years: workerData.years }) }); }
catch (e) { parentPort.postMessage({ ok: false, error: String(e.message ?? e).slice(0, 300) }); }
finally { db.close(); }
