// Доверие окон к сертификату сервера на Linux — отдельно от main.js, чтобы проверять тестами без
// Electron (см. linux-trust.test.js).
//
// ЗАЧЕМ. На Windows окна (Chromium) доверяют хранилищу Windows, куда корень домена приезжает
// групповыми политиками. На Linux Chromium смотрит в свою базу NSS, а не в /etc/ssl/certs: корень
// организации, поставленный в систему (postinst пакета, update-ca-certificates), окна не видят, и
// вход в «Искру» показал бы ошибку сертификата. Поэтому на Linux главный процесс сам досматривает
// цепочку, которую Chromium отверг ТОЛЬКО из-за неизвестного корня: если она сходится к одному из
// наших корней (системное хранилище, вшитый rosstat-root-ca.crt, папка ca/, машинная политика), —
// принимаем. Любую другую ошибку (чужое имя, просрочен, отозван) не трогаем: решает Chromium.
//
// Проверяется то же, что проверил бы браузер с этим корнем в доверенных:
//   • имя сервера (или IP) есть в сертификате;
//   • каждый сертификат цепочки действует сейчас;
//   • каждый выпущен следующим (подпись сходится), а выпускающий — УЦ (CA:TRUE);
//   • цепочка упирается в наш корень: он сам в цепочке или подписал её последнее звено.

const { X509Certificate } = require('crypto');

const MAX_CHAIN = 8;

// Цепочка PEM из объекта Certificate Electron (сертификат + issuerCert…).
function chainFromElectron(cert) {
  const out = [];
  let c = cert;
  for (let i = 0; i < MAX_CHAIN && c && c.data; i += 1) {
    out.push(c.data);
    const next = c.issuerCert;
    if (!next || next === c || (next.fingerprint && next.fingerprint === c.fingerprint)) break;
    c = next;
  }
  return out;
}

function parse(pem) {
  try { return new X509Certificate(pem); } catch { return null; }
}

function activeAt(cert, now) {
  const from = Date.parse(cert.validFrom);
  const to = Date.parse(cert.validTo);
  return Number.isFinite(from) && Number.isFinite(to) && from <= now && now <= to;
}

function issuedBy(child, issuer) {
  try { return issuer.ca && child.checkIssued(issuer) && child.verify(issuer.publicKey); } catch { return false; }
}

function nameMatches(leaf, hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '');
  if (!host) return false;
  try {
    if (/^[\d.]+$/.test(host) || host.includes(':')) return !!leaf.checkIP(host);
    return !!leaf.checkHost(host);
  } catch { return false; }
}

/**
 * @param chainPem  [лист, промежуточный…] — как отдал Chromium
 * @param hostname  имя сервера из запроса
 * @param anchorsPem наши корни (PEM)
 * @returns true — цепочка сходится к нашему корню и в остальном годна
 */
function isChainTrusted(chainPem, hostname, anchorsPem, now = Date.now()) {
  const chain = (chainPem || []).slice(0, MAX_CHAIN).map(parse);
  if (!chain.length || chain.some((c) => !c)) return false;
  if (!nameMatches(chain[0], hostname)) return false;
  if (!chain.every((c) => activeAt(c, now))) return false;
  for (let i = 0; i + 1 < chain.length; i += 1) {
    if (!issuedBy(chain[i], chain[i + 1])) return false;
  }
  const anchors = (anchorsPem || []).map(parse).filter((a) => a && a.ca && activeAt(a, now));
  return chain.some((c) => anchors.some((a) => a.fingerprint256 === c.fingerprint256 || issuedBy(c, a)));
}

// Системное хранилище Debian/Astra: один файл со всеми корнями (update-ca-certificates).
function splitPemBundle(text) {
  return String(text || '').match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];
}

module.exports = { chainFromElectron, isChainTrusted, splitPemBundle };
