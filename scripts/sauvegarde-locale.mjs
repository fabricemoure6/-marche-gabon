// Sauvegarde LOCALE de la base Marché Gabon (Cloudflare D1) : une copie complète, chiffrée, sur cet ordinateur.
//
//   node scripts/sauvegarde-locale.mjs                      → télécharge la base et l'enregistre chiffrée
//   node scripts/sauvegarde-locale.mjs --dechiffrer <fichier> → recrée le fichier .sql lisible à partir d'une copie
//
// Dossier des copies : variable MG_SAUVEGARDES, sinon Documents\Sauvegardes-MarcheGabon. On garde les 30 dernières.
// Chiffrement : AES-256-GCM, clé tirée du mot de passe par scrypt. Sans le mot de passe, la copie est illisible
// (il n'y a AUCUN moyen de la récupérer si le mot de passe est perdu).
// Format : "MGBK1" | sel (16 o) | iv (12 o) | données chiffrées | étiquette GCM (16 o).
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DB = 'marche-gabon-db';
const KEEP = 30;
const MAGIC = Buffer.from('MGBK1');
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = process.env.MG_SAUVEGARDES || path.join(os.homedir(), 'Documents', 'Sauvegardes-MarcheGabon');

const stop = msg => { console.error('\n✖ ' + msg); process.exit(1); };
const wrangler = (args, opts = {}) => spawnSync('npx', ['wrangler', ...args], { cwd: ROOT, shell: true, encoding: 'utf8', ...opts });
const key = (pw, salt) => crypto.scryptSync(pw, salt, 32, SCRYPT);

// Saisie masquée (le mot de passe ne s'affiche pas à l'écran)
function ask(question) {
  return new Promise(resolve => {
    const stdin = process.stdin;
    process.stdout.write(question);
    let s = '';
    stdin.setRawMode && stdin.setRawMode(true);
    stdin.resume(); stdin.setEncoding('utf8');
    const on = ch => {
      for (const c of ch) {
        if (c === '\r' || c === '\n') { stdin.setRawMode && stdin.setRawMode(false); stdin.pause(); stdin.off('data', on); process.stdout.write('\n'); return resolve(s); }
        if (c === '\u0003') { process.stdout.write('\n'); process.exit(1); }
        if (c === '\b' || c === '\u007f') { if (s) { s = s.slice(0, -1); process.stdout.write('\b \b'); } continue; }
        s += c; process.stdout.write('*');
      }
    };
    stdin.on('data', on);
  });
}

async function sauvegarder() {
  fs.mkdirSync(DIR, { recursive: true });
  console.log('Sauvegarde locale de Marché Gabon\nDossier : ' + DIR + '\n');

  // 1. Connexion Cloudflare (une seule fois : une page s'ouvre dans le navigateur)
  const who = wrangler(['whoami']);
  if (/not authenticated/i.test((who.stdout || '') + (who.stderr || ''))) {
    console.log('Connexion à Cloudflare : une page va s\'ouvrir dans le navigateur, cliquez sur « Allow ».');
    if (wrangler(['login'], { stdio: 'inherit' }).status !== 0) stop('Connexion à Cloudflare impossible.');
  }

  // 2. Mot de passe de chiffrement (demandé avant le téléchargement, pour ne laisser aucun fichier en clair en cas d'erreur)
  const pw = await ask('Mot de passe de la sauvegarde (12 caractères minimum) : ');
  if (pw.length < 12) stop('Mot de passe trop court : 12 caractères minimum.');
  if ((await ask('Retapez-le : ')) !== pw) stop('Les deux mots de passe sont différents.');

  // 3. Téléchargement de toute la base (structure + données)
  const stamp = new Date().toISOString().slice(0, 16).replace('T', '_').replace(':', 'h');
  const plain = path.join(DIR, `.en-cours-${process.pid}.sql`);
  const out = path.join(DIR, `marche-gabon_${stamp}.sauvegarde`);
  console.log('\nTéléchargement de la base depuis Cloudflare… (quelques minutes si la connexion est lente)');
  const r = wrangler(['d1', 'export', DB, '--remote', '--output', JSON.stringify(plain)], { stdio: 'inherit' });
  if (r.status !== 0 || !fs.existsSync(plain) || !fs.statSync(plain).size) { fs.rmSync(plain, { force: true }); stop('Le téléchargement a échoué (connexion Internet ?). Réessayez.'); }

  // 4. Chiffrement, puis suppression de la copie en clair
  try {
    const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key(pw, salt), iv);
    const fd = fs.openSync(out + '.tmp', 'w');
    fs.writeSync(fd, Buffer.concat([MAGIC, salt, iv]));
    for await (const chunk of fs.createReadStream(plain)) fs.writeSync(fd, cipher.update(chunk));
    fs.writeSync(fd, cipher.final()); fs.writeSync(fd, cipher.getAuthTag()); fs.closeSync(fd);
  } finally {
    fs.rmSync(plain, { force: true });
  }
  fs.renameSync(out + '.tmp', out);

  // 5. Vérification : on relit la copie avec le mot de passe
  await dechiffrer(out, pw, null);

  // 6. On garde les 30 dernières copies
  const all = fs.readdirSync(DIR).filter(f => /^marche-gabon_.*\.sauvegarde$/.test(f)).sort();
  for (const f of all.slice(0, Math.max(0, all.length - KEEP))) fs.rmSync(path.join(DIR, f));

  const mo = (fs.statSync(out).size / 1048576).toFixed(1);
  console.log(`\n✔ Sauvegarde terminée et vérifiée : ${path.basename(out)} (${mo} Mo)`);
  console.log(`  ${Math.min(all.length, KEEP)} copie(s) dans ${DIR}`);
  console.log('  Gardez le mot de passe en lieu sûr : sans lui, la copie est illisible.');
}

// Déchiffre `file` vers `dest` (.sql). dest = null : vérifie seulement que la copie est lisible et intacte.
async function dechiffrer(file, pw, dest) {
  const size = fs.statSync(file).size;
  const fd = fs.openSync(file, 'r');
  const head = Buffer.alloc(33), tag = Buffer.alloc(16);
  fs.readSync(fd, head, 0, 33, 0); fs.readSync(fd, tag, 0, 16, size - 16); fs.closeSync(fd);
  if (!head.subarray(0, 5).equals(MAGIC)) stop('Ce fichier n\'est pas une sauvegarde Marché Gabon.');
  const d = crypto.createDecipheriv('aes-256-gcm', key(pw, head.subarray(5, 21)), head.subarray(21, 33));
  d.setAuthTag(tag);
  const tmp = dest ? dest + '.tmp' : null;
  const fdo = tmp ? fs.openSync(tmp, 'w') : null;
  try {
    for await (const chunk of fs.createReadStream(file, { start: 33, end: size - 17 })) { const b = d.update(chunk); if (fdo !== null) fs.writeSync(fdo, b); }
    const b = d.final(); if (fdo !== null) fs.writeSync(fdo, b);
  } catch {
    if (fdo !== null) { fs.closeSync(fdo); fs.rmSync(tmp, { force: true }); }
    stop(dest ? 'Mot de passe incorrect, ou fichier abîmé.' : 'La vérification de la copie a échoué : recommencez la sauvegarde.');
  }
  if (fdo !== null) { fs.closeSync(fdo); fs.renameSync(tmp, dest); }
}

const i = process.argv.indexOf('--dechiffrer');
if (i > 0) {
  const file = process.argv[i + 1];
  if (!file || !fs.existsSync(file)) stop('Indiquez le fichier .sauvegarde à ouvrir (glissez-le sur OUVRIR_SAUVEGARDE.bat).');
  const pw = await ask('Mot de passe de la sauvegarde : ');
  const dest = file.replace(/\.sauvegarde$/, '') + '.sql';
  await dechiffrer(file, pw, dest);
  console.log('\n✔ Copie lisible créée : ' + dest + '\n  Elle contient les données en clair : supprimez-la dès que vous n\'en avez plus besoin.');
} else {
  await sauvegarder();
}
