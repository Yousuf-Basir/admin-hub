// Link a Pocket ID account to an existing Grafana user with the same login (e.g. the local "admin"), so passkey
// sign-in opens that user instead of failing with "user already exists". Grafana looks up OAuth users by
// (auth_module, auth_id) first; auth_id is the Pocket ID user id (the token's sub).
// Run as Grafana's account (keeps SQLite side files owned by it): node link-grafana.mjs <grafana.db> <login> <sub>
import { DatabaseSync } from 'node:sqlite';

const [file, login, sub] = process.argv.slice(2);
const db = new DatabaseSync(file);
db.exec('PRAGMA busy_timeout = 10000');
const user = db.prepare('SELECT id FROM user WHERE login = ?').get(login);
if (!user) { console.log('none'); process.exit(0); }
const have = db.prepare("SELECT user_id FROM user_auth WHERE auth_module = 'oauth_generic_oauth' AND auth_id = ?").get(sub);
if (have) { console.log(have.user_id === user.id ? 'linked' : 'other'); process.exit(0); }
db.prepare("INSERT INTO user_auth (user_id, auth_module, auth_id, created) VALUES (?, 'oauth_generic_oauth', ?, datetime('now'))").run(user.id, sub);
console.log('new');
