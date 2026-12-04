// ============================================================
// Animaldex — Cloudflare Worker (backend real, tiempo real)
// ============================================================
// Sustituye a las funciones serverless de Vercel (que no se estaban
// desplegando correctamente). Corre en la red de Cloudflare, con
// acceso NATIVO a D1 (sin HTTP intermedio → mucho más rápido) y
// llega directo a Cloudflare Images. Mismo esquema de contraseñas
// (scrypt) para no invalidar las cuentas ya creadas.
// ============================================================

import { scryptSync, randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import {
  argentinaDateParts,
  birthdayIdempotencyKey,
  birthdayMatchParams,
  birthdayNotificationCopy,
  evaluatePersonalPetBirthday,
} from '../lib/petBirthday.ts';
import {
  ensureReelsSchema,
  handleAuthReelAction,
  handleMuxWebhook,
  handlePublicReelAction,
  loadReadyReels,
  runReelCleanup,
} from './reelsMux.js';
import {
  ensureStoriesSchema,
  handleAuthStoryAction,
  handlePublicStoryAction,
  loadStoryRail,
  currentIdentity,
  runStoryCleanup,
} from './stories.js';
import {
  alertVisibilitySql,
  handleAuthAdoptionAction,
  handlePublicAdoptionAction,
  processPendingImageDeletions,
  renewAlertLifecycleSql,
} from './adoptionPosts.js';
import { adoptionActiveSearchLabel } from '../lib/adoptionLifecycle.ts';
import { alertWithinRadiusKm, boundingBox, localitiesMatch, validLatLng } from '../lib/feedGeo.ts';
import { storageFilename, validateImageUpload } from './imageUpload.js';
import {
  legacyTextCondition,
  normalizeTerritory,
  rowMatchesTerritory,
  territoryCondition,
  territoryFromText,
  territoryRejected,
} from './geoFilter.js';
import { pickLocalityRelevantPostIds, pickTrendingPostIds } from '../lib/feedRanking.ts';
import { parseLastLocation, shouldWriteLastLocation } from '../lib/lastLocation.ts';
import { getMuxThumbnail } from '../lib/reels.ts';
import {
  EXPO_PUSH_BATCH_MAX,
  EXPO_PUSH_RECEIPTS_URL,
  EXPO_PUSH_SEND_URL,
  assignPushToken,
  alertRenewalPushIdempotencyKey,
  alertRenewalPushMessage,
  birthdayPushIdempotencyKey,
  birthdayPushMessage,
  displayPersonName,
  isExpoPushToken,
  locationPushIdempotencyKey,
  locationPushMessage,
  mergeNotificationPrefs,
  prefAllows,
  tokensToDisableFromReceipts,
  tokensToDisableFromTickets,
} from '../lib/pushPolicy.ts';
import { PUSH_KIND, listingCommentActivityItem, schedulePushCenterWork, scheduledJobKind } from '../lib/pushCenter.ts';
import { actorDisplayName, flushDuePushBatches, ingestPushEvent } from './pushBatches.js';
import { breedIdInsertFragment } from './alertBreedWrite.js';
import {
  readProfileContactVisible,
  readUserContact,
  updateProfilePetContactVisible,
  updateUserPetContact,
} from './contactWrite.js';
import {
  actorPublicName,
  groupLostBreedMatchEvents,
  lostBreedMatchActivityCopy,
  lostBreedMatchGroupKey,
  lostBreedMatchIdempotencyKey,
  lostBreedMatchLocationKey,
  lostBreedMatchPushIdempotencyKey,
  pickLostBreedMatchTargets,
  breedDisplayFromId,
} from '../lib/lostBreedMatch.ts';
import {
  contactSourceForPet,
  parseOwnerContactFields,
  publicOwnerContactPayload,
  publicPetProfileShelter,
} from '../lib/petOwnerContact.ts';
import {
  POST_PET_IDENTITY_ERROR,
  POST_PET_NOT_OWNED_ERROR,
  petAllowedForAuthorIdentity,
} from '../lib/petOwnership.ts';
import {
  PET_SUFFIX_RESERVED_ERROR,
  PET_TAKEN_ERROR,
  PET_USERNAME_INVALID_ERROR,
  hasPetSuffix,
  isValidPetUsername,
  parsePetUsernameInput,
  petUsernameCandidates,
  PET_DELETE_TOMBSTONE_SQL,
  petDeleteTombstoneRows,
  resolvePetUsernameUpdate,
  suggestPetUsernameBase,
} from '../lib/petHandles.ts';
import {
  ADOPTION_CONTACT_REQUIRED,
  parseProtectorAdoptionContact,
} from '../lib/adoptionContact.ts';
import {
  LISTING_RENEW_OWNER_ERROR,
  listingRenewRejectReason,
} from '../lib/listingLifecycle.ts';
import {
  ALERT_ALREADY_RESOLVED,
  ALERT_RENEW_MS,
  ALERT_RESOLVE_OWNER_ERROR,
  ALERT_RESOLVE_TYPE_ERROR,
  ALERT_RESOLVED_NOT_RENEWABLE,
  alertNeedsRenewalNotice,
  alertRenewalPushCopy,
  alertRenewalPushType,
  allowedResolutionForType,
  parseAlertResolutionType,
  parseAlertType,
} from '../lib/alerts.ts';
import {
  TAG_CODE_INVALID,
  TAG_CODE_REQUIRED,
  TAG_CODE_TAKEN,
  parseIncomingTagCode,
  parseManualTagCode,
} from '../lib/tags.ts';
import { acceptedBio } from '../lib/bio.ts';
import {
  PET_TRANSFER_FORBIDDEN,
  PET_TRANSFER_IDENTIFIER_ERROR,
  PET_TRANSFER_PAGE_FORBIDDEN,
  PET_TRANSFER_PAGE_REQUIRED,
  PET_TRANSFER_PENDING_EXISTS,
  PET_TRANSFER_SELF_ERROR,
  PET_TRANSFER_STALE,
  PET_TRANSFER_USER_NOT_FOUND,
  countsAsPageAdoption,
  remappedCareStatus,
  sameOwnerSnapshot,
  transferAcceptedCopy,
  transferLookupAllowed,
  transferRejectedCopy,
  transferRequestedCopy,
} from '../lib/petTransfer.ts';
import { handleGeo } from './geo.js';
import { geoColumns, geoInsertFragment, geoUpdateFragment, normalizeIncomingPlace, placeIdRejected } from './geoWrite.js';
import { locationReferenceInsertFragment } from './alertLocationWrite.js';

// ---------- Helpers D1 ----------
async function d1(env, sql, params = []) {
  const res = await env.DB.prepare(sql).bind(...params).all();
  return res.results || [];
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    // El navegador puede reutilizar el preflight. No cachea el cuerpo ni la sesión.
    'Access-Control-Max-Age': '7200',
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders() },
  });
}

const POST_CAPTION_MAX = 1000;
const ALLOWED_POST_BACKGROUNDS = new Set([
  'orange-gradient-01',
  'pink-gradient-01',
  'blue-gradient-01',
  'teal-gradient-01',
  'sunset-gradient-01',
  'purple-gradient-01',
  'forest-gradient-01',
  'night-gradient-01',
  'solid-coral-01',
  'solid-teal-01',
  'solid-navy-01',
  'animaldex-paws-01',
]);

const clean = (s, max = 300) => String(s == null ? '' : s).slice(0, max).trim();

// Usuarios con permiso para generar chapitas QR (links de invitación).
// Solo estos usernames pueden usar las acciones createTag/listTags.
const ADMIN_USERNAMES = ['lucasfuentes'];

// ---------- Envío genérico de SMS vía Twilio (reutilizado por varios endpoints) ----------
async function sendTwilioSms(env, toPhone, body) {
  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN || !env.TWILIO_PHONE_NUMBER) {
    return { ok: false, provider: 'demo', reason: 'Twilio no configurado' };
  }
  try {
    const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: 'Basic ' + btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ To: toPhone, From: env.TWILIO_PHONE_NUMBER, Body: body }).toString(),
    });
    const respJson = await resp.json();
    if (!resp.ok) return { ok: false, provider: 'twilio', reason: respJson.message || 'error Twilio' };
    return { ok: true, provider: 'twilio', sid: respJson.sid };
  } catch (e) {
    return { ok: false, provider: 'twilio', reason: e.message };
  }
}

// ---------- Password hashing (idéntico al esquema anterior) ----------
function hashPassword(password, salt) {
  return scryptSync(password, salt, 64).toString('hex');
}
const newSalt = () => randomBytes(16).toString('hex');
const newToken = () => randomBytes(32).toString('hex');

// ---------- Sesiones ----------
const SESSION_TTL = 90 * 24 * 60 * 60 * 1000; // 90 días

async function createSession(env, userId) {
  const token = newToken();
  const now = Date.now();
  await d1(env, 'INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)', [
    token, userId, now, now + SESSION_TTL,
  ]);
  return token;
}

async function authUser(request, env, body) {
  const header = request.headers.get('authorization');
  let token = '';
  if (header && header.startsWith('Bearer ')) token = header.slice(7);
  else if (body && body.sessionToken) token = String(body.sessionToken);
  if (!token || token.length < 32) return null;
  const rows = await d1(env, 'SELECT user_id, expires_at FROM sessions WHERE token = ?', [token]);
  if (!rows[0]) return null;
  if (Date.now() > rows[0].expires_at) {
    d1(env, 'DELETE FROM sessions WHERE token = ?', [token]).catch(() => {});
    return null;
  }
  return rows[0].user_id;
}


function profileRow(r, opts = {}) {
  const row = {
    id: r.id,
    accountId: r.account_id,
    type: r.type,
    name: r.name,
    username: r.username,
    avatar: r.avatar_url || null,
    bio: r.bio || '',
    location: r.location || '',
    locality: r.locality || null,
    phone: r.phone || '',
    createdAt: r.created_at,
    petContactVisible: readProfileContactVisible(r),
  };
  if (opts.includeAdoptionContact) {
    row.adoptionWhatsapp = r.adoption_whatsapp || null;
    row.adoptionPhone = r.adoption_phone || null;
  }
  return row;
}

async function ensureProfilesSchema(env) {
  if (env._profilesReady) return;
  await d1(env, `CREATE TABLE IF NOT EXISTS profiles (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    type TEXT NOT NULL,
    name TEXT NOT NULL,
    username TEXT NOT NULL,
    avatar_url TEXT,
    bio TEXT DEFAULT '',
    created_at INTEGER NOT NULL
  )`);
  await d1(env, 'CREATE UNIQUE INDEX IF NOT EXISTS idx_profiles_username ON profiles (username)');
  await d1(env, 'CREATE INDEX IF NOT EXISTS idx_profiles_account ON profiles (account_id)');
  try {
    await env.DB.prepare('ALTER TABLE posts ADD COLUMN author_profile_id TEXT').run();
  } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE posts ADD COLUMN image_w INTEGER').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE posts ADD COLUMN image_h INTEGER').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE posts ADD COLUMN background_id TEXT').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE pets ADD COLUMN profile_id TEXT').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE pets ADD COLUMN care_status TEXT').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE pets ADD COLUMN sex TEXT').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE pets ADD COLUMN adoption_started_at INTEGER').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE pets ADD COLUMN birth_date TEXT').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE pets ADD COLUMN size TEXT').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE pets ADD COLUMN neutered INTEGER').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE pets ADD COLUMN archived_at INTEGER').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE profiles ADD COLUMN location TEXT').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE profiles ADD COLUMN phone TEXT').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE profiles ADD COLUMN locality TEXT').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE profiles ADD COLUMN adoption_whatsapp TEXT').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE profiles ADD COLUMN adoption_phone TEXT').run(); } catch (_) {}
  await d1(env, 'CREATE INDEX IF NOT EXISTS idx_pets_profile ON pets (profile_id)');
  await d1(env, 'CREATE INDEX IF NOT EXISTS idx_pets_birth_date ON pets (birth_date)');
  // Historial de adopciones completadas. Una fila = una transferencia real del
  // MISMO pet_id (no se duplica el perfil). care_status no escribe acá.
  // Futuro (no expuesto todavía):
  //   INSERT pet_transfers (...);
  //   UPDATE pets SET user_id = :nuevo, profile_id = :perfilNuevoONull WHERE id = :petId;
  //   → Mascotas baja porque ya no tiene profile_id del refugio
  //   → Adoptados sube porque hay fila en pet_transfers
  await d1(env, `CREATE TABLE IF NOT EXISTS pet_transfers (
    id TEXT PRIMARY KEY,
    pet_id TEXT NOT NULL,
    from_profile_id TEXT NOT NULL,
    from_user_id TEXT NOT NULL,
    to_user_id TEXT NOT NULL,
    to_profile_id TEXT,
    created_at INTEGER NOT NULL
  )`);
  await d1(env, 'CREATE INDEX IF NOT EXISTS idx_pet_transfers_from ON pet_transfers (from_profile_id)');
  await d1(env, 'CREATE INDEX IF NOT EXISTS idx_pet_transfers_pet ON pet_transfers (pet_id)');
  await ensurePetTransferRequestsSchema(env);
  env._profilesReady = true;
}

async function ensurePetTransferRequestsSchema(env) {
  if (env._petTransferRequestsReady) return;
  await d1(env, `CREATE TABLE IF NOT EXISTS pet_transfer_requests (
    id TEXT PRIMARY KEY,
    pet_id TEXT NOT NULL,
    sender_user_id TEXT NOT NULL,
    source_profile_id TEXT,
    recipient_user_id TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    responded_at INTEGER,
    completed_at INTEGER,
    cancelled_at INTEGER
  )`);
  await d1(env, 'CREATE INDEX IF NOT EXISTS idx_ptr_recipient_status ON pet_transfer_requests (recipient_user_id, status)');
  await d1(env, 'CREATE INDEX IF NOT EXISTS idx_ptr_sender_status ON pet_transfer_requests (sender_user_id, status)');
  await d1(env, 'CREATE INDEX IF NOT EXISTS idx_ptr_pet_status ON pet_transfer_requests (pet_id, status)');
  env._petTransferRequestsReady = true;
}

// Keep in sync with lib/publicHandles.ts and cf-pages-worker.src.js
const RESERVED_PUBLIC_USERNAMES = new Set([
  'p', 'pet', 'a', 'm', 'r', 'login', 'register', 'auth', 'feed', 'reels', 'alerts', 'alertas',
  'marketplace', 'mercado', 'admin', 'api', 'crear', 'mascotas', 'actividad', 'perfil', 'explorar',
  'verificar', 'escanear', 'entrar', 'tienda', 'vender', 'user', 'users', 'assets', '_expo',
  'index', 'home', 'app', 'www', 'static', 'public', 'nueva-mascota', 'editar-perfil',
  'editar-perfil-publico', 'crear-alerta', 'mis-alertas', 'mis-productos', 'mercado-favoritos', 'transfer',
  'favicon.ico', 'robots.txt',
  'well-known', 'adopciones',
]);

function isReservedPublicUsername(username) {
  return RESERVED_PUBLIC_USERNAMES.has(String(username || '').toLowerCase());
}

async function usernameTaken(env, username, allowAccountId, allowProfileId, allowPetId) {
  const handle = String(username || '').toLowerCase();
  if (isReservedPublicUsername(handle) || usernameLooksLikePhone(handle)) return true;
  const users = await d1(env, 'SELECT id FROM users WHERE LOWER(username) = ?', [handle]);
  if (users[0] && users[0].id !== allowAccountId) return true;
  const profiles = await d1(env, 'SELECT id FROM profiles WHERE LOWER(username) = ?', [handle]);
  if (profiles[0] && profiles[0].id !== allowProfileId) return true;
  const pets = await d1(env, 'SELECT id FROM pets WHERE LOWER(username) = ?', [handle]);
  if (pets[0] && pets[0].id !== allowPetId) return true;
  try {
    const aliases = await d1(env, 'SELECT pet_id FROM pet_username_aliases WHERE LOWER(old_username) = ?', [handle]);
    if (aliases[0]) return true;
  } catch (_) {}
  return false;
}

function humanPetSuffixBlocked(username) {
  return hasPetSuffix(username) ? PET_SUFFIX_RESERVED_ERROR : null;
}

async function findPetByHandleOrAlias(env, ref) {
  const key = String(ref || '').trim();
  if (!key) return null;
  const pets = await d1(env, 'SELECT * FROM pets WHERE id = ? OR LOWER(username) = LOWER(?) LIMIT 1', [key, key]);
  if (pets[0]) return pets[0];
  try {
    const aliases = await d1(env, 'SELECT pet_id FROM pet_username_aliases WHERE LOWER(old_username) = LOWER(?) LIMIT 1', [key]);
    if (aliases[0] && aliases[0].pet_id) {
      const rows = await d1(env, 'SELECT * FROM pets WHERE id = ? LIMIT 1', [aliases[0].pet_id]);
      return rows[0] || null;
    }
  } catch (_) {}
  return null;
}

function isUniqueConstraintError(err) {
  return /UNIQUE/i.test(String(err && err.message ? err.message : err || ''));
}

async function takenPetHandleSet(env, candidates, excludePetId) {
  const set = new Set();
  if (!candidates.length) return set;
  const ph = candidates.map(() => '?').join(',');
  const [pets, users, profiles] = await Promise.all([
    d1(env, `SELECT id, LOWER(username) AS u FROM pets WHERE LOWER(username) IN (${ph})`, candidates),
    d1(env, `SELECT LOWER(username) AS u FROM users WHERE LOWER(username) IN (${ph})`, candidates),
    d1(env, `SELECT LOWER(username) AS u FROM profiles WHERE LOWER(username) IN (${ph})`, candidates),
  ]);
  for (const r of pets) {
    if (excludePetId && r.id === excludePetId) continue;
    if (r.u) set.add(r.u);
  }
  for (const r of users) if (r.u) set.add(r.u);
  for (const r of profiles) if (r.u) set.add(r.u);
  try {
    const aliases = await d1(
      env,
      `SELECT pet_id, LOWER(old_username) AS u FROM pet_username_aliases WHERE LOWER(old_username) IN (${ph})`,
      candidates
    );
    for (const r of aliases) {
      if (r.u) set.add(r.u);
    }
  } catch (_) {}
  return set;
}

/** Aliases de migración inicial + tombstone de delete. No se usan para renombres. */
async function ensurePetHandleAliasSchema(env) {
  if (env._petAliasSchemaReady) return;
  await d1(env, `CREATE TABLE IF NOT EXISTS pet_username_aliases (
    old_username TEXT PRIMARY KEY,
    pet_id TEXT NOT NULL,
    new_username TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`);
  await d1(env, 'CREATE INDEX IF NOT EXISTS idx_pet_username_aliases_pet ON pet_username_aliases (pet_id)');
  env._petAliasSchemaReady = true;
}

async function suggestFreePetUsername(env, base, excludePetId) {
  const candidates = petUsernameCandidates(base || 'mascota', 40);
  const taken = await takenPetHandleSet(env, candidates, excludePetId);
  for (const c of candidates) {
    if (!taken.has(c)) return c;
  }
  return null;
}

async function ensureLastLocationSchema(env) {
  if (env._lastLocationReady) return;
  try { await env.DB.prepare('ALTER TABLE users ADD COLUMN last_lat REAL').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE users ADD COLUMN last_lng REAL').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE users ADD COLUMN last_location_updated_at INTEGER').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE users ADD COLUMN last_locality TEXT').run(); } catch (_) {}
  try { await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_users_last_locality ON users (last_locality)').run(); } catch (_) {}
  try { await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_users_last_location_updated ON users (last_location_updated_at)').run(); } catch (_) {}
  env._lastLocationReady = true;
}

async function ensureAuthSchema(env) {
  if (env._authSchemaReady) return;
  try { await env.DB.prepare('ALTER TABLE users ADD COLUMN email TEXT').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE users ADD COLUMN email_verified_at INTEGER').run(); } catch (_) {}
  await ensureLastLocationSchema(env);
  await d1(env, `CREATE TABLE IF NOT EXISTS otp_challenges (
    id TEXT PRIMARY KEY,
    phone TEXT NOT NULL,
    purpose TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    send_count INTEGER NOT NULL DEFAULT 0,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    last_sent_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    verified_at INTEGER,
    created_at INTEGER NOT NULL
  )`);
  await d1(env, 'CREATE INDEX IF NOT EXISTS idx_otp_phone_purpose ON otp_challenges (phone, purpose, created_at)');
  try {
    await env.DB.prepare(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users (email) WHERE email IS NOT NULL'
    ).run();
  } catch (_) {}
  try {
    await env.DB.prepare(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_verified_phone ON users (verified_phone) WHERE verified_phone IS NOT NULL'
    ).run();
  } catch (_) {}
  env._authSchemaReady = true;
}

async function ensureActivityEventsSchema(env) {
  if (env._activityEventsReady) return;
  await d1(env, `CREATE TABLE IF NOT EXISTS activity_events (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    user_id TEXT NOT NULL,
    pet_id TEXT,
    idempotency_key TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    body TEXT,
    metadata TEXT,
    created_at INTEGER NOT NULL
  )`);
  await d1(env, 'CREATE UNIQUE INDEX IF NOT EXISTS idx_activity_events_key ON activity_events (idempotency_key)');
  await d1(env, 'CREATE INDEX IF NOT EXISTS idx_activity_events_user ON activity_events (user_id, created_at DESC)');
  env._activityEventsReady = true;
}

async function ensureAlertsSchema(env) {
  if (env._alertsSchemaReady) return;
  try { await env.DB.prepare('ALTER TABLE alerts ADD COLUMN resolved_at INTEGER').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE alerts ADD COLUMN resolution_type TEXT').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE alerts ADD COLUMN renewed_at INTEGER').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE alerts ADD COLUMN sex TEXT').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE alerts ADD COLUMN author_profile_id TEXT').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE alerts ADD COLUMN contact_whatsapp TEXT').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE alerts ADD COLUMN contact_phone TEXT').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE alerts ADD COLUMN renewal_notified_at INTEGER').run(); } catch (_) {}
  env._alertsSchemaReady = true;
}

async function ensureListingsContactSchema(env) {
  if (env._listingsContactReady) return;
  try { await env.DB.prepare('ALTER TABLE listings ADD COLUMN contact_method TEXT').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE listings ADD COLUMN contact_value TEXT').run(); } catch (_) {}
  try { await env.DB.prepare('ALTER TABLE listings ADD COLUMN renewed_at INTEGER').run(); } catch (_) {}
  env._listingsContactReady = true;
}

async function ensurePetTagsPublicCode(env) {
  if (env._petTagsPublicCodeReady) return;
  try { await env.DB.prepare('ALTER TABLE pet_tags ADD COLUMN public_code TEXT').run(); } catch (_) {}
  try { await env.DB.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_pet_tags_public_code ON pet_tags (public_code)').run(); } catch (_) {}
  env._petTagsPublicCodeReady = true;
}

async function ensurePushSchema(env) {
  if (env._pushSchemaReady) return;
  await d1(env, `CREATE TABLE IF NOT EXISTS user_push_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    expo_push_token TEXT NOT NULL UNIQUE,
    platform TEXT NOT NULL,
    device_id TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
  )`);
  await d1(env, 'CREATE INDEX IF NOT EXISTS idx_user_push_tokens_user ON user_push_tokens (user_id, enabled)');
  await d1(env, `CREATE TABLE IF NOT EXISTS user_notification_prefs (
    user_id TEXT PRIMARY KEY,
    location INTEGER NOT NULL DEFAULT 1,
    birthday INTEGER NOT NULL DEFAULT 1,
    lost_pet INTEGER NOT NULL DEFAULT 1,
    adoption INTEGER NOT NULL DEFAULT 1,
    comment INTEGER NOT NULL DEFAULT 1,
    like INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  )`);
  await d1(env, `CREATE TABLE IF NOT EXISTS push_sends (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`);
  await d1(env, `CREATE TABLE IF NOT EXISTS push_tickets (
    id TEXT PRIMARY KEY,
    expo_push_token TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`);
  env._pushSchemaReady = true;
}

async function ensureLocationActorColumn(env) {
  if (env._locationActorReady) return;
  try {
    await env.DB.prepare('ALTER TABLE location_shares ADD COLUMN actor_user_id TEXT').run();
  } catch (_) {}
  env._locationActorReady = true;
}

function mapPushTokenRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    userId: r.user_id,
    expoPushToken: r.expo_push_token,
    platform: r.platform,
    deviceId: r.device_id || null,
    enabled: Number(r.enabled) === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastSeenAt: r.last_seen_at,
  };
}

async function loadNotificationPrefs(env, userId) {
  const rows = await d1(env, 'SELECT * FROM user_notification_prefs WHERE user_id = ?', [userId]);
  return mergeNotificationPrefs(rows[0] || null);
}

async function disablePushTokens(env, tokens, nowMs) {
  if (!tokens.length) return;
  for (const token of tokens) {
    await d1(env, 'UPDATE user_push_tokens SET enabled = 0, updated_at = ? WHERE expo_push_token = ?', [nowMs, token]);
  }
}

async function sendExpoPush(messages) {
  if (!messages.length) return { tickets: [], tokens: [] };
  const tokens = messages.map((m) => String(m.to || ''));
  const resp = await fetch(EXPO_PUSH_SEND_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Accept-Encoding': 'gzip, deflate',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(messages.length === 1 ? messages[0] : messages),
  });
  const json = await resp.json().catch(() => ({}));
  const tickets = Array.isArray(json.data) ? json.data : json.data ? [json.data] : [];
  return { tickets, tokens };
}

async function notifyUserPush(env, input) {
  const nowMs = input.nowMs || Date.now();
  await ensurePushSchema(env);
  const claim = await env.DB.prepare(
    'INSERT OR IGNORE INTO push_sends (id, type, user_id, created_at) VALUES (?, ?, ?, ?)'
  )
    .bind(input.idempotencyKey, input.type, input.userId, nowMs)
    .run();
  if (!claim || !claim.meta || claim.meta.changes < 1) return { sent: 0, skipped: 'duplicate' };

  const prefs = await loadNotificationPrefs(env, input.userId);
  if (!prefAllows(prefs, input.type)) return { sent: 0, skipped: 'pref_off' };

  const rows = await d1(
    env,
    'SELECT * FROM user_push_tokens WHERE user_id = ? AND enabled = 1',
    [input.userId]
  );
  if (!rows.length) return { sent: 0, skipped: 'no_token' };

  const messages = rows.map((r) => input.buildMessage(r.expo_push_token));
  let sent = 0;
  for (let i = 0; i < messages.length; i += EXPO_PUSH_BATCH_MAX) {
    const batch = messages.slice(i, i + EXPO_PUSH_BATCH_MAX);
    try {
      const { tickets, tokens } = await sendExpoPush(batch);
      const dead = tokensToDisableFromTickets(tickets, tokens);
      if (dead.length) await disablePushTokens(env, dead, nowMs);
      for (let t = 0; t < tickets.length; t++) {
        if (tickets[t] && tickets[t].status === 'ok' && tickets[t].id) {
          sent += 1;
          await d1(
            env,
            'INSERT OR IGNORE INTO push_tickets (id, expo_push_token, created_at) VALUES (?, ?, ?)',
            [tickets[t].id, tokens[t], nowMs]
          ).catch(() => {});
        }
      }
    } catch (_) {
      // El evento de Activity ya está persistido; no revertimos el claim.
    }
  }
  return { sent };
}

async function processPushReceipts(env, nowMs = Date.now()) {
  await ensurePushSchema(env);
  const rows = await d1(env, 'SELECT id, expo_push_token FROM push_tickets ORDER BY created_at ASC LIMIT 80');
  if (!rows.length) return { checked: 0 };
  const ids = rows.map((r) => r.id);
  const ticketToToken = {};
  rows.forEach((r) => {
    ticketToToken[r.id] = r.expo_push_token;
  });
  try {
    const resp = await fetch(EXPO_PUSH_RECEIPTS_URL, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
    });
    const json = await resp.json().catch(() => ({}));
    const receipts = json.data || {};
    const dead = tokensToDisableFromReceipts(receipts, ticketToToken);
    if (dead.length) await disablePushTokens(env, dead, nowMs);
    for (const id of ids) {
      if (receipts[id]) {
        await d1(env, 'DELETE FROM push_tickets WHERE id = ?', [id]).catch(() => {});
      }
    }
    return { checked: ids.length, disabled: dead.length };
  } catch (_) {
    return { checked: 0 };
  }
}

async function runPersonalPetBirthdays(env, nowMs = Date.now()) {
  await ensureProfilesSchema(env);
  await ensureActivityEventsSchema(env);
  await ensurePushSchema(env);
  const today = argentinaDateParts(nowMs);
  const { monthDay, includeFeb29OnFeb28 } = birthdayMatchParams(today);
  const rows = await d1(
    env,
    `SELECT p.id, p.name, p.username, p.user_id, p.birth_date, p.emoji, p.avatar_url,
            p.profile_id, p.archived_at, pr.type AS profile_type
       FROM pets p
       LEFT JOIN profiles pr ON pr.id = p.profile_id
      WHERE p.archived_at IS NULL
        AND p.birth_date IS NOT NULL
        AND (p.profile_id IS NULL OR pr.type = 'personal')
        AND (
          substr(p.birth_date, 6, 5) = ?
          OR (? = 1 AND substr(p.birth_date, 6, 5) = '02-29')
        )`,
    [monthDay, includeFeb29OnFeb28 ? 1 : 0]
  );

  let inserted = 0;
  let skipped = 0;
  for (const row of rows) {
    try {
      const decision = evaluatePersonalPetBirthday(
        {
          birthDate: row.birth_date,
          archivedAt: row.archived_at,
          profileId: row.profile_id,
          profileType: row.profile_type,
        },
        nowMs
      );
      if (!decision.notify) {
        skipped += 1;
        continue;
      }
      const key = birthdayIdempotencyKey(row.id, today.year);
      const copy = birthdayNotificationCopy(row.name, decision.years);
      const metadata = JSON.stringify({
        ownerUserId: row.user_id,
        petId: row.id,
        petUsername: row.username || null,
        petName: row.name,
        petEmoji: row.emoji || null,
        petAvatar: row.avatar_url || null,
        years: decision.years,
      });
      const res = await env.DB.prepare(
        `INSERT OR IGNORE INTO activity_events
          (id, type, user_id, pet_id, idempotency_key, title, body, metadata, created_at)
         VALUES (?, 'birthday', ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(key, row.user_id, row.id, key, copy.title, copy.body, metadata, nowMs)
        .run();
      if (res && res.meta && res.meta.changes > 0) {
        inserted += 1;
        try {
          await notifyUserPush(env, {
            userId: row.user_id,
            type: 'birthday',
            idempotencyKey: birthdayPushIdempotencyKey(row.id, today.year),
            nowMs,
            buildMessage: (token) =>
              birthdayPushMessage({
                token,
                petName: row.name,
                petId: row.id,
                petUsername: row.username || null,
                years: decision.years,
              }),
          });
        } catch (_) {}
      } else skipped += 1;
    } catch (_) {
      skipped += 1;
    }
  }
  return { considered: rows.length, inserted, skipped, date: `${today.year}-${monthDay}` };
}

async function runAlertRenewalReminders(env, nowMs = Date.now()) {
  await ensureAlertsSchema(env);
  await ensurePushSchema(env);
  const dueBefore = nowMs - ALERT_RENEW_MS;
  let rows = [];
  try {
    rows = await d1(
      env,
      `SELECT id, user_id, type, pet_name, species, created_at, renewed_at, renewal_notified_at, resolved_at, status
         FROM alerts
        WHERE (status IS NULL OR status = 'active')
          AND resolved_at IS NULL
          AND COALESCE(renewed_at, created_at) <= ?
          AND (renewal_notified_at IS NULL OR renewal_notified_at < COALESCE(renewed_at, created_at))
        LIMIT 40`,
      [dueBefore]
    );
  } catch (_) {
    return { considered: 0, notified: 0 };
  }

  let notified = 0;
  for (const row of rows) {
    try {
      if (!alertNeedsRenewalNotice(row, nowMs)) continue;
      const bump = Number(row.renewed_at || row.created_at || 0);
      const copy = alertRenewalPushCopy(row);
      await notifyUserPush(env, {
        userId: row.user_id,
        type: alertRenewalPushType(row.type),
        idempotencyKey: alertRenewalPushIdempotencyKey(row.id, bump),
        nowMs,
        buildMessage: (token) =>
          alertRenewalPushMessage({
            token,
            title: copy.title,
            body: copy.body,
            alertId: row.id,
          }),
      });
      await d1(env, 'UPDATE alerts SET renewal_notified_at = ? WHERE id = ?', [nowMs, row.id]);
      notified += 1;
    } catch (_) {}
  }
  return { considered: rows.length, notified };
}

async function ensurePersonalProfile(env, userId) {
  const existing = await d1(env, "SELECT * FROM profiles WHERE account_id = ? AND type = 'personal'", [userId]);
  if (existing[0]) return existing[0];
  const users = await d1(env, 'SELECT * FROM users WHERE id = ?', [userId]);
  if (!users[0]) return null;
  const u = users[0];
  let username = String(u.username || 'user').toLowerCase();
  if (hasPetSuffix(username) || await usernameTaken(env, username, userId)) {
    username = (username.replace(/\.pet$/i, '').slice(0, 14) + Date.now().toString(36).slice(-4)).slice(0, 20);
  }
  const id = `prf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await d1(
    env,
    'INSERT INTO profiles (id, account_id, type, name, username, avatar_url, bio, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [id, userId, 'personal', u.name, username, u.avatar_url || null, u.bio || '', Date.now()]
  );
  const rows = await d1(env, 'SELECT * FROM profiles WHERE id = ?', [id]);
  return rows[0];
}

async function createAccount(env, { username, name, password, email, phone }) {
  const salt = newSalt();
  const passHash = hashPassword(password, salt);
  const id = `u-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await d1(
    env,
    'INSERT INTO users (id, username, name, pass_hash, salt, created_at, email, email_verified_at, verified_phone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [id, username, name, passHash, salt, Date.now(), email || null, null, phone || null]
  );
  try {
    await ensureProfilesSchema(env);
    await ensurePersonalProfile(env, id);
  } catch (_) {}
  const token = await createSession(env, id);
  const rows = await d1(env, 'SELECT * FROM users WHERE id = ?', [id]);
  return { token, user: publicUser(rows[0]) };
}

// ============================================================
// AUTH
// ============================================================

const USERNAME_RE = /^[a-z0-9_.]{3,20}$/;
const EMAIL_RE = /^[a-z0-9._%+\-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
const EMAIL_MAX = 254;
const PASSWORD_MIN = 6;
const AR_MOBILE_E164_RE = /^\+549\d{10}$/;
const E164_RE = /^\+[1-9]\d{8,14}$/;
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_SEND_WINDOW_MS = 15 * 60 * 1000;
const OTP_RESEND_GAP_MS = 30 * 1000;
const OTP_MAX_SENDS = 3;
const OTP_MAX_ATTEMPTS = 5;
const OTP_TICKET_TTL_MS = 15 * 60 * 1000;

function digitsAndPlus(raw) {
  const s = String(raw || '').trim();
  let out = '';
  for (const ch of s) {
    if (ch === '+' && out.length === 0) out += '+';
    else if (ch >= '0' && ch <= '9') out += ch;
  }
  if (out.startsWith('00')) out = `+${out.slice(2)}`;
  return out;
}

function argentineNational10(raw) {
  let d = digitsAndPlus(raw).replace(/^\+/, '');
  if (!d) return null;
  if (d.startsWith('54')) d = d.slice(2);
  if (d.startsWith('9') && d.length === 11) d = d.slice(1);
  while (d.startsWith('0')) d = d.slice(1);
  for (const areaLen of [2, 3, 4]) {
    if (d.length > areaLen + 2 && d.slice(areaLen, areaLen + 2) === '15') {
      const candidate = d.slice(0, areaLen) + d.slice(areaLen + 2);
      if (candidate.length === 10) return candidate;
    }
  }
  if (d.length === 10) return d;
  return null;
}

function normalizeArMobile(raw) {
  const national = argentineNational10(raw);
  if (!national) return null;
  const e164 = `+549${national}`;
  return AR_MOBILE_E164_RE.test(e164) ? e164 : null;
}

function normalizePhone(raw) {
  const compact = digitsAndPlus(raw);
  if (AR_MOBILE_E164_RE.test(compact)) return compact;
  const ar = normalizeArMobile(raw);
  if (ar) return ar;
  if (E164_RE.test(compact) && compact.startsWith('+') && !compact.startsWith('+54')) return compact;
  return null;
}

function isValidEmail(raw) {
  const email = String(raw || '').trim().toLowerCase();
  return email.length >= 6 && email.length <= EMAIL_MAX && EMAIL_RE.test(email);
}

function usernameLooksLikePhone(username) {
  const handle = String(username || '').trim().toLowerCase();
  if (/^\d{8,15}$/.test(handle)) return true;
  if (/^\+?\d{8,15}$/.test(handle)) return true;
  return normalizePhone(handle) != null;
}

function classifyIdentifier(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { kind: 'invalid', value: '', reason: 'empty' };
  if (trimmed.includes('@')) {
    const email = trimmed.toLowerCase();
    if (!isValidEmail(email)) return { kind: 'invalid', value: email, reason: 'email' };
    return { kind: 'email', value: email };
  }
  const phone = normalizePhone(trimmed);
  if (phone) return { kind: 'phone', value: phone };
  const username = trimmed.replace(/^@/, '').toLowerCase();
  if (USERNAME_RE.test(username) && !usernameLooksLikePhone(username)) {
    return { kind: 'username', value: username };
  }
  return { kind: 'invalid', value: trimmed, reason: 'format' };
}

function otpSecret(env) {
  return env.OTP_SECRET || '';
}

function smsConfigured(env) {
  return !!(
    otpSecret(env) &&
    env.TWILIO_ACCOUNT_SID &&
    env.TWILIO_AUTH_TOKEN &&
    env.TWILIO_PHONE_NUMBER
  );
}

function hashOtpCode(secret, phone, purpose, code) {
  return createHmac('sha256', secret).update(`otp|${purpose}|${phone}|${code}`).digest('hex');
}

function hashesEqual(a, b) {
  const aa = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (aa.length !== bb.length || aa.length === 0) return false;
  return timingSafeEqual(aa, bb);
}

function signPhoneTicket(secret, purpose, phone, exp) {
  const sig = createHmac('sha256', secret).update(`ticket|${purpose}|${phone}|${exp}`).digest('hex');
  return `${exp}.${sig}`;
}

function readPhoneTicket(secret, purpose, phone, ticket) {
  const parts = String(ticket || '').split('.');
  if (parts.length !== 2) return false;
  const exp = Number(parts[0]);
  if (!exp || Date.now() > exp) return false;
  const expected = signPhoneTicket(secret, purpose, phone, exp);
  return hashesEqual(expected, ticket);
}

function otpRowState(row) {
  if (!row) return null;
  return {
    sendCount: Number(row.send_count) || 0,
    attemptCount: Number(row.attempt_count) || 0,
    lastSentAt: Number(row.last_sent_at) || 0,
    expiresAt: Number(row.expires_at) || 0,
    verifiedAt: row.verified_at == null ? null : Number(row.verified_at),
    createdAt: Number(row.created_at) || 0,
  };
}

function canSendOtp(row, now) {
  if (!row || row.verifiedAt) return { ok: true };
  if (now - row.lastSentAt < OTP_RESEND_GAP_MS) {
    return { ok: false, error: 'Esperá unos segundos antes de reenviar el código.' };
  }
  if (row.createdAt + OTP_SEND_WINDOW_MS > now && row.sendCount >= OTP_MAX_SENDS) {
    return { ok: false, error: 'Demasiados envíos. Probá de nuevo más tarde.' };
  }
  return { ok: true };
}

function canAttemptOtp(row, now) {
  if (!row) return { ok: false, error: 'Solicitá un código primero.' };
  if (row.verifiedAt) return { ok: false, error: 'Ese código ya fue usado.' };
  if (now > row.expiresAt) return { ok: false, error: 'El código expiró, solicitá uno nuevo.' };
  if (row.attemptCount >= OTP_MAX_ATTEMPTS) {
    return { ok: false, error: 'Demasiados intentos. Solicitá un código nuevo.' };
  }
  return { ok: true };
}

function nextSendState(row, now) {
  const windowExpired = row ? now - row.createdAt >= OTP_SEND_WINDOW_MS : true;
  if (!row || windowExpired || row.verifiedAt) {
    return {
      sendCount: 1,
      attemptCount: 0,
      lastSentAt: now,
      expiresAt: now + OTP_TTL_MS,
      verifiedAt: null,
      createdAt: now,
      fresh: true,
    };
  }
  return {
    ...row,
    sendCount: row.sendCount + 1,
    lastSentAt: now,
    expiresAt: now + OTP_TTL_MS,
    attemptCount: 0,
    fresh: false,
  };
}

const otpSendByIp = new Map();
function otpIpLimited(ip, now) {
  const key = ip || 'unknown';
  const rec = otpSendByIp.get(key);
  if (!rec || now - rec.start >= OTP_SEND_WINDOW_MS) {
    otpSendByIp.set(key, { start: now, n: 1 });
    return false;
  }
  if (rec.n >= 8) return true;
  rec.n += 1;
  return false;
}

// Rate limit mínimo de shareLocation: 1 envío / 45s por IP + mascota (memoria, sin tabla).
const SHARE_LOCATION_WINDOW_MS = 45 * 1000;
const SHARE_LOCATION_MAX = 1;
const shareLocationByKey = new Map();
function shareLocationLimited(ip, petId, now) {
  const key = `${ip || 'unknown'}|${petId}`;
  const rec = shareLocationByKey.get(key);
  if (!rec || now - rec.start >= SHARE_LOCATION_WINDOW_MS) {
    shareLocationByKey.set(key, { start: now, n: 1 });
    return false;
  }
  if (rec.n >= SHARE_LOCATION_MAX) return true;
  rec.n += 1;
  return false;
}

// Rate limit de /upload: 20 imágenes por minuto (memoria, sin tabla, igual que
// los otros límites del Worker). Una publicación con varias fotos entra
// cómoda; un script que quiera quemar la cuota de Cloudflare Images, no.
// Se cuenta por cuenta Y por IP: así una cuenta no se multiplica cambiando de
// red, ni una IP creando cuentas.
// Sin `export`: el runtime toma los exports nombrados del módulo de entrada
// como entrypoints y rechaza el arranque si alguno no es una función.
const UPLOAD_WINDOW_MS = 60 * 1000;
const UPLOAD_MAX_PER_WINDOW = 20;
const uploadByKey = new Map();
function uploadCounterHit(key, now) {
  const rec = uploadByKey.get(key);
  if (!rec || now - rec.start >= UPLOAD_WINDOW_MS) {
    uploadByKey.set(key, { start: now, n: 1 });
    return false;
  }
  if (rec.n >= UPLOAD_MAX_PER_WINDOW) return true;
  rec.n += 1;
  return false;
}
function uploadLimited(userId, ip, now) {
  // Se evalúan las dos claves siempre, para que ninguna quede sin contar.
  const byUser = uploadCounterHit(`u|${userId}`, now);
  const byIp = uploadCounterHit(`i|${ip || 'unknown'}`, now);
  return byUser || byIp;
}

function phoneLookupValues(phoneOrRaw) {
  const values = new Set();
  const compact = digitsAndPlus(phoneOrRaw);
  if (compact) values.add(compact);
  const national = argentineNational10(phoneOrRaw);
  if (national) {
    values.add(national);
    values.add(`+549${national}`);
    values.add(`+54${national}`);
  }
  const e164 = normalizePhone(phoneOrRaw);
  if (e164) values.add(e164);
  return [...values];
}

async function findUsersByPhone(env, phoneOrRaw) {
  const values = phoneLookupValues(phoneOrRaw);
  if (values.length === 0) return [];
  const ph = values.map(() => '?').join(',');
  return d1(env, `SELECT * FROM users WHERE verified_phone IN (${ph})`, values);
}

function publicUser(u) {
  const contact = readUserContact(u);
  return {
    id: u.id,
    username: u.username,
    name: u.name,
    avatarUrl: u.avatar_url || null,
    bio: u.bio || '',
    location: u.location || '',
    verifiedPhone: u.verified_phone || null,
    email: u.email || null,
    emailVerified: !!u.email_verified_at,
    createdAt: u.created_at,
    contactWhatsapp: contact.contactWhatsapp,
    contactPhone: contact.contactPhone,
    petContactVisible: contact.petContactVisible,
  };
}

async function handleAuth(request, env) {
  const body = await request.json().catch(() => ({}));
  const action = clean(body.action, 30);

  try {
    await ensureAuthSchema(env);
    await ensureProfilesSchema(env);

    if (action === 'register') {
      const username = clean(body.username, 20).toLowerCase();
      const name = clean(body.name, 60) || username;
      const password = String(body.password || '');
      if (!USERNAME_RE.test(username)) {
        return json({ error: 'El usuario debe tener 3-20 caracteres: letras, números, punto o guion bajo' }, 400);
      }
      if (humanPetSuffixBlocked(username)) {
        return json({ error: PET_SUFFIX_RESERVED_ERROR }, 400);
      }
      if (isReservedPublicUsername(username) || usernameLooksLikePhone(username)) {
        return json({ error: 'Ese nombre de usuario no está disponible' }, 400);
      }
      if (name.length < 2) return json({ error: 'Escribe tu nombre' }, 400);
      if (password.length < PASSWORD_MIN) return json({ error: 'La contraseña debe tener al menos 6 caracteres' }, 400);
      if (await usernameTaken(env, username, null)) {
        return json({ error: 'Ese nombre de usuario ya está en uso' }, 409);
      }
      const created = await createAccount(env, { username, name, password, email: null, phone: null });
      return json({ ok: true, ...created });
    }

    if (action === 'registerEmail') {
      const email = String(body.email || '').trim().toLowerCase();
      const username = clean(String(body.username || '').replace(/^@/, ''), 20).toLowerCase();
      const password = String(body.password || '');
      if (!isValidEmail(email)) return json({ error: 'Escribe un correo válido' }, 400);
      if (password.length < PASSWORD_MIN) return json({ error: 'La contraseña debe tener al menos 6 caracteres' }, 400);
      if (humanPetSuffixBlocked(username)) {
        return json({ error: PET_SUFFIX_RESERVED_ERROR }, 400);
      }
      if (!USERNAME_RE.test(username) || isReservedPublicUsername(username) || usernameLooksLikePhone(username)) {
        return json({ error: 'El usuario debe tener 3-20 caracteres y no puede parecer un teléfono ni una ruta del sistema' }, 400);
      }
      const existingEmail = await d1(env, 'SELECT id FROM users WHERE email IS NOT NULL AND LOWER(email) = ?', [email]);
      if (existingEmail[0]) return json({ error: 'Ese correo ya está en uso' }, 409);
      if (await usernameTaken(env, username, null)) {
        return json({ error: 'Ese nombre de usuario ya está en uso' }, 409);
      }
      const created = await createAccount(env, { username, name: username, password, email, phone: null });
      return json({ ok: true, ...created });
    }

    if (action === 'registerPhone') {
      const phone = normalizePhone(body.phone);
      const username = clean(String(body.username || '').replace(/^@/, ''), 20).toLowerCase();
      const password = String(body.password || '');
      const ticket = String(body.ticket || '');
      const secret = otpSecret(env);
      if (!phone) return json({ error: 'Número de teléfono inválido' }, 400);
      if (!secret) return json({ error: 'La verificación por SMS no está disponible' }, 503);
      if (!readPhoneTicket(secret, 'signup', phone, ticket)) {
        return json({ error: 'Verificá tu teléfono antes de crear la cuenta' }, 400);
      }
      if (password.length < PASSWORD_MIN) return json({ error: 'La contraseña debe tener al menos 6 caracteres' }, 400);
      if (humanPetSuffixBlocked(username)) {
        return json({ error: PET_SUFFIX_RESERVED_ERROR }, 400);
      }
      if (!USERNAME_RE.test(username) || isReservedPublicUsername(username) || usernameLooksLikePhone(username)) {
        return json({ error: 'El usuario debe tener 3-20 caracteres y no puede parecer un teléfono ni una ruta del sistema' }, 400);
      }
      const existingPhone = await findUsersByPhone(env, phone);
      if (existingPhone[0]) return json({ error: 'Ese teléfono ya está en uso' }, 409);
      if (await usernameTaken(env, username, null)) {
        return json({ error: 'Ese nombre de usuario ya está en uso' }, 409);
      }
      const created = await createAccount(env, { username, name: username, password, email: null, phone });
      return json({ ok: true, ...created });
    }

    if (action === 'checkEmail') {
      const email = String(body.email || '').trim().toLowerCase();
      if (!isValidEmail(email)) return json({ ok: true, available: false, reason: 'invalid' });
      const rows = await d1(env, 'SELECT id FROM users WHERE email IS NOT NULL AND LOWER(email) = ?', [email]);
      return json({ ok: true, available: rows.length === 0 });
    }

    if (action === 'login') {
      const identifierRaw = body.identifier != null ? String(body.identifier) : String(body.username || '');
      const password = String(body.password || '');
      const classified = classifyIdentifier(identifierRaw);
      const invalid = { error: 'Usuario o contraseña incorrectos' };
      if (classified.kind === 'invalid') return json(invalid, 401);
      let rows = [];
      if (classified.kind === 'email') {
        rows = await d1(env, 'SELECT * FROM users WHERE email IS NOT NULL AND LOWER(email) = ?', [classified.value]);
      } else if (classified.kind === 'phone') {
        rows = await findUsersByPhone(env, classified.value);
      } else {
        rows = await d1(env, 'SELECT * FROM users WHERE LOWER(username) = ?', [classified.value]);
      }
      if (!rows[0]) return json(invalid, 401);
      const u = rows[0];
      if (hashPassword(password, u.salt) !== u.pass_hash) return json(invalid, 401);
      const token = await createSession(env, u.id);
      return json({ ok: true, token, user: publicUser(u) });
    }

    if (action === 'me') {
      const userId = await authUser(request, env, body);
      if (!userId) return json({ error: 'Sesión inválida o expirada' }, 401);
      const rows = await d1(env, 'SELECT * FROM users WHERE id = ?', [userId]);
      if (!rows[0]) return json({ error: 'Usuario no encontrado' }, 401);
      return json({ ok: true, user: publicUser(rows[0]) });
    }

    if (action === 'logout') {
      const header = request.headers.get('authorization');
      const token = header && header.startsWith('Bearer ') ? header.slice(7) : String(body.sessionToken || '');
      if (token) await d1(env, 'DELETE FROM sessions WHERE token = ?', [token]).catch(() => {});
      return json({ ok: true });
    }

    if (action === 'updateProfile') {
      const userId = await authUser(request, env, body);
      if (!userId) return json({ error: 'Sesión inválida' }, 401);
      const name = clean(body.name, 60);
      const bioRes = acceptedBio(body.bio);
      if (!bioRes.ok) return json({ error: bioRes.error }, 400);
      const bio = bioRes.bio;
      const location = clean(body.location, 60);
      const avatarUrl = clean(body.avatarUrl, 500) || null;
      const nextUsername = body.username != null
        ? clean(String(body.username).replace(/^@/, ''), 20).toLowerCase()
        : '';
      if (nextUsername) {
        if (!USERNAME_RE.test(nextUsername)) {
          return json({ error: 'El usuario debe tener 3-20 caracteres: letras, números, punto o guion bajo' }, 400);
        }
        if (humanPetSuffixBlocked(nextUsername)) {
          return json({ error: PET_SUFFIX_RESERVED_ERROR }, 400);
        }
        if (isReservedPublicUsername(nextUsername) || usernameLooksLikePhone(nextUsername)) {
          return json({ error: 'Ese nombre de usuario no está disponible' }, 400);
        }
        await ensureProfilesSchema(env);
        const personal = await ensurePersonalProfile(env, userId);
        if (await usernameTaken(env, nextUsername, userId, personal && personal.id)) {
          return json({ error: 'Ese nombre de usuario ya está en uso' }, 409);
        }
        await d1(env, 'UPDATE users SET username = ? WHERE id = ?', [nextUsername, userId]);
        if (personal) {
          await d1(
            env,
            "UPDATE profiles SET username = ? WHERE id = ? AND type = 'personal'",
            [nextUsername, personal.id]
          );
        }
      }
      if (placeIdRejected(body)) return json({ error: 'Esa ubicación no está en el catálogo' }, 400);
      const place = normalizeIncomingPlace(body);
      const geo = await geoUpdateFragment(env, 'users', place);
      await d1(
        env,
        `UPDATE users SET name = COALESCE(NULLIF(?, ''), name), bio = ?, location = ?, avatar_url = COALESCE(?, avatar_url)${geo.sql} WHERE id = ?`,
        [name, bio, location, avatarUrl, ...geo.values, userId]
      );
      if (body.contactWhatsapp !== undefined || body.contactPhone !== undefined || body.petContactVisible !== undefined) {
        const parsed = parseOwnerContactFields(
          body.contactWhatsapp !== undefined ? body.contactWhatsapp : undefined,
          body.contactPhone !== undefined ? body.contactPhone : undefined
        );
        if (!parsed.ok) return json({ error: parsed.error }, 400);
        const current = await d1(env, 'SELECT * FROM users WHERE id = ?', [userId]);
        const prev = readUserContact(current[0]);
        await updateUserPetContact(env, userId, {
          whatsapp: body.contactWhatsapp !== undefined ? parsed.whatsapp : prev.contactWhatsapp,
          phone: body.contactPhone !== undefined ? parsed.phone : prev.contactPhone,
          visible: body.petContactVisible !== undefined ? !!body.petContactVisible : prev.petContactVisible,
        });
      }
      const rows = await d1(env, 'SELECT * FROM users WHERE id = ?', [userId]);
      return json({ ok: true, user: publicUser(rows[0]) });
    }

    return json({ error: 'Acción desconocida' }, 400);
  } catch (e) {
    return json({ error: `Auth: ${e.message}` }, 502);
  }
}

// ============================================================
// DB (datos: feed, posts, mascotas, tiempo real...)
// ============================================================

function postRow(r) {
  return {
    id: r.id,
    userId: r.user_id,
    petId: r.pet_id,
    image: r.image,
    imageWidth: r.image_w ?? null,
    imageHeight: r.image_h ?? null,
    caption: r.caption,
    createdAt: r.created_at,
    likeCount: r.like_count || 0,
    commentCount: r.comment_count || 0,
    petName: r.pet_name || null,
    petEmoji: r.pet_emoji || null,
    petAvatar: r.pet_avatar || null,
    petSpecies: r.pet_species || null,
    petUsername: r.pet_username || null,
    username: r.username || null,
    userName: r.user_name || null,
    authorProfileId: r.author_profile_id || null,
    authorProfileType: r.author_profile_type || null,
    authorProfileName: r.author_profile_name || null,
    authorProfileUsername: r.author_profile_username || null,
    authorProfileAvatar: r.author_profile_avatar || null,
    backgroundId: r.background_id || null,
  };
}

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}
function daysInMonth(year, month) {
  if (month < 1 || month > 12) return 0;
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}
function parseBirthDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || '').trim());
  if (!m) return null;
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
}
function isValidBirthDate(value, nowMs = Date.now()) {
  const parsed = parseBirthDate(value);
  if (!parsed) return false;
  const { year, month, day } = parsed;
  const now = new Date(nowMs);
  if (year < 1980 || year > now.getFullYear()) return false;
  if (day < 1 || day > daysInMonth(year, month)) return false;
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return false;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return date.getTime() <= today.getTime();
}
function ageFromBirthDate(value, nowMs = Date.now()) {
  if (!isValidBirthDate(value, nowMs)) return '';
  const parsed = parseBirthDate(value);
  const now = new Date(nowMs);
  let years = now.getFullYear() - parsed.year;
  let months = now.getMonth() + 1 - parsed.month;
  let days = now.getDate() - parsed.day;
  if (days < 0) {
    months -= 1;
  }
  if (months < 0) {
    years -= 1;
    months += 12;
  }
  if (years < 0) return '';
  if (years >= 1) return years === 1 ? '1 año' : `${years} años`;
  if (months >= 1) return months === 1 ? '1 mes' : `${months} meses`;
  if (days <= 1) return 'Recién nacido';
  return `${days} días`;
}
function normalizeSpecies(raw) {
  const s = clean(raw, 20).toLowerCase();
  if (s === 'perro' || s === 'gato' || s === 'otro') return s;
  if (s === 'conejo' || s === 'loro' || s === 'hámster' || s === 'hamster') return s === 'hamster' ? 'hámster' : s;
  return '';
}
function normalizeSize(raw) {
  const s = clean(raw, 20).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (s === 'pequeno' || s === 'mediano' || s === 'grande') return s;
  return '';
}
/** Solo macho | hembra | null. Cualquier otro valor se rechaza. */
function parsePetSex(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: null };
  const s = clean(raw, 20).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (s === 'macho' || s === 'hembra') return { ok: true, value: s };
  return { ok: false };
}
function normalizeNeutered(value) {
  if (value === true || value === 1 || value === '1' || value === 'si' || value === 'sí' || value === 'true') return 1;
  if (value === false || value === 0 || value === '0' || value === 'no' || value === 'false') return 0;
  return null;
}
function emojiForSpecies(species) {
  if (species === 'perro') return '🐶';
  if (species === 'gato') return '🐱';
  if (species === 'conejo') return '🐰';
  if (species === 'loro') return '🦜';
  if (species === 'hámster') return '🐹';
  return '🐾';
}

function slugHandle(name) {
  const base = String(name || 'pet').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 16);
  return (base.length >= 3 ? base : (base + 'pet')).slice(0, 16);
}
function petRow(r) {
  const birthDate = r.birth_date || null;
  const computedAge = ageFromBirthDate(birthDate);
  return {
    id: r.id,
    userId: r.user_id,
    name: r.name,
    username: r.username || null,
    species: r.species,
    breed: r.breed || '',
    age: computedAge || r.age || '',
    bio: r.bio || '',
    emoji: r.emoji || '🐾',
    avatarUrl: r.avatar_url || null,
    createdAt: r.created_at,
    profileId: r.profile_id || null,
    careStatus: r.care_status || null,
    sex: r.sex || null,
    birthDate,
    size: r.size || null,
    neutered: r.neutered == null ? null : Number(r.neutered) === 1,
    adoptionStartedAt: r.adoption_started_at || null,
    archivedAt: r.archived_at || null,
  };
}

async function findOwnedPet(env, petId, userId) {
  const id = clean(petId, 80);
  if (!id) return null;
  const rows = await d1(env, 'SELECT * FROM pets WHERE (id = ? OR LOWER(username) = LOWER(?)) AND user_id = ? LIMIT 1', [id, id, userId]);
  return rows[0] || null;
}

function publicTransferUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username || null,
    name: row.name || row.username || null,
    avatarUrl: row.avatar_url || null,
  };
}

function transferRequestRow(r) {
  return {
    id: r.id,
    petId: r.pet_id,
    senderUserId: r.sender_user_id,
    sourceProfileId: r.source_profile_id || null,
    recipientUserId: r.recipient_user_id,
    status: r.status,
    createdAt: r.created_at,
    respondedAt: r.responded_at || null,
    completedAt: r.completed_at || null,
    cancelledAt: r.cancelled_at || null,
  };
}

async function findTransferRecipient(env, raw) {
  const classified = classifyIdentifier(raw);
  if (!transferLookupAllowed(classified.kind)) {
    return { error: PET_TRANSFER_IDENTIFIER_ERROR };
  }
  let rows = [];
  if (classified.kind === 'email') {
    rows = await d1(env, 'SELECT * FROM users WHERE email IS NOT NULL AND LOWER(email) = ?', [classified.value]);
  } else {
    rows = await findUsersByPhone(env, classified.value);
  }
  if (!rows[0]) return { error: PET_TRANSFER_USER_NOT_FOUND };
  return { user: rows[0] };
}

async function recordTransferActivity(env, input) {
  await ensureActivityEventsSchema(env);
  await d1(
    env,
    `INSERT OR IGNORE INTO activity_events
      (id, type, user_id, pet_id, idempotency_key, title, body, metadata, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.id,
      input.type,
      input.userId,
      input.petId,
      input.idempotencyKey,
      input.title,
      input.body,
      JSON.stringify(input.metadata || {}),
      input.now,
    ]
  ).catch(() => {});
  await notifyUserPush(env, {
    userId: input.userId,
    type: 'adoption',
    idempotencyKey: `push:${input.idempotencyKey}`,
    nowMs: input.now,
    buildMessage: (token) => ({
      to: token,
      title: input.title,
      body: input.body,
      sound: 'default',
      priority: 'default',
      channelId: 'mascotas',
      data: {
        type: 'pet_transfer',
        requestId: input.requestId,
        petId: input.petId,
        url: `/transfer/${input.requestId}`,
      },
    }),
  }).catch(() => {});
}

const POST_SELECT = `
  SELECT p.*,
    (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) AS like_count,
    (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) AS comment_count,
    pet.name AS pet_name, pet.emoji AS pet_emoji, pet.avatar_url AS pet_avatar, pet.species AS pet_species, pet.username AS pet_username,
    u.username AS username, u.name AS user_name,
    ap.id AS author_profile_id, ap.type AS author_profile_type, ap.name AS author_profile_name,
    ap.username AS author_profile_username, ap.avatar_url AS author_profile_avatar,
    p.image_w, p.image_h
  FROM posts p
  LEFT JOIN pets pet ON pet.id = p.pet_id
  LEFT JOIN users u ON u.id = p.user_id
  LEFT JOIN profiles ap ON ap.id = p.author_profile_id
`;

// ============================================================
// ALERTAS (animales perdidos/encontrados) — feed independiente,
// filtrado por localidad. Estructura pensada para poder agregar
// después: avistamientos, "mascota recuperada", coincidencias,
// notificaciones, radio de búsqueda y mapa — sin migrar datos.
// ============================================================

function alertRow(r, viewerLiked) {
  const now = Date.now();
  const renewedAt = r.renewed_at || r.created_at;
  return {
    id: r.id,
    userId: r.user_id,
    type: r.type,
    status: r.resolved_at || r.status === 'resolved' ? 'resolved' : (r.status || 'active'),
    petName: r.pet_name || null,
    species: r.species,
    breed: r.breed || '',
    breedId: r.breed_id || null,
    placeId: r.place_id || null,
    description: r.description || '',
    image: r.image,
    locality: r.locality,
    province: r.province || '',
    country: r.country || 'AR',
    lat: r.lat ?? null,
    lon: r.lon ?? null,
    locationReference: r.location_reference || null,
    eventDate: r.event_date ?? null,
    createdAt: r.created_at,
    renewedAt,
    bumpedAt: renewedAt,
    resolvedAt: r.resolved_at || null,
    resolutionType: r.resolution_type || null,
    sex: r.sex || null,
    authorProfileId: r.author_profile_id || null,
    likeCount: r.like_count || 0,
    commentCount: r.comment_count || 0,
    isLiked: !!viewerLiked,
    username: r.username || null,
    userName: r.user_name || null,
    userAvatar: r.user_avatar || null,
    mediaKind: r.media_kind || null,
    adoptionSize: r.adoption_size === 'small' || r.adoption_size === 'medium' || r.adoption_size === 'large' ? r.adoption_size : null,
    speciesConfirmed: Number(r.species_confirmed) === 1,
    expiresAt: r.expires_at ?? null,
    pausedAt: r.paused_at ?? null,
    activeSearchLabel: adoptionActiveSearchLabel(
      {
        type: r.type,
        status: r.status,
        mediaKind: r.media_kind,
        expiresAt: r.expires_at,
        pausedAt: r.paused_at,
        resolvedAt: r.resolved_at,
        adoptionActiveMs: r.adoption_active_ms,
        adoptionActiveSince: r.adoption_active_since,
      },
      now
    ),
  };
}

const ALERT_SELECT = `
  SELECT a.*,
    (SELECT COUNT(*) FROM alert_likes al WHERE al.alert_id = a.id) AS like_count,
    (SELECT COUNT(*) FROM alert_comments ac WHERE ac.alert_id = a.id) AS comment_count,
    u.username AS username, u.name AS user_name, u.avatar_url AS user_avatar
  FROM alerts a
  LEFT JOIN users u ON u.id = a.user_id
`;

// Marca isLiked en un array de filas de alerta ya resueltas, para un
// viewer opcional (puede ser null si no hay sesión).
async function attachLikedFlags(env, rows, viewerId) {
  if (!viewerId || rows.length === 0) return rows.map((r) => alertRow(r, false));
  const ids = rows.map((r) => r.id);
  const ph = ids.map(() => '?').join(',');
  const liked = await d1(env, `SELECT alert_id FROM alert_likes WHERE user_id = ? AND alert_id IN (${ph})`, [viewerId, ...ids]);
  const likedSet = new Set(liked.map((l) => l.alert_id));
  return rows.map((r) => alertRow(r, likedSet.has(r.id)));
}

async function recordLostBreedMatches(env, notifyUserPush, input) {
  const found = input.found;
  if (!found || found.type !== 'found' || !found.breedId) return { matched: 0 };
  let lostRows = [];
  try {
    lostRows = await d1(
      env,
      `SELECT id, user_id, type, status, resolved_at, species, breed_id, locality, place_id
       FROM alerts
       WHERE type = 'lost'
         AND (status IS NULL OR status = 'active')
         AND resolved_at IS NULL
         AND species = ?
         AND breed_id = ?`,
      [found.species, found.breedId]
    );
  } catch (_) {
    return { matched: 0 };
  }
  const lostAlerts = lostRows.map((r) => ({
    id: r.id,
    userId: r.user_id,
    type: r.type,
    status: r.status,
    resolvedAt: r.resolved_at,
    species: r.species,
    breedId: r.breed_id,
    locality: r.locality,
    placeId: r.place_id,
  }));
  const targets = pickLostBreedMatchTargets(found, lostAlerts, input.actor && input.actor.id);
  await ensureActivityEventsSchema(env);
  let matched = 0;
  for (const lost of targets) {
    const recipientId = lost.userId;
    const key = lostBreedMatchIdempotencyKey({
      foundAlertId: found.id,
      lostAlertId: lost.id,
      recipientUserId: recipientId,
    });
    const actorName = actorPublicName(input.actor);
    const copy = lostBreedMatchActivityCopy({ actorUsername: actorName, breedId: found.breedId });
    const locationKey = lostBreedMatchLocationKey(lost, found);
    const metadata = JSON.stringify({
      foundAlertId: found.id,
      lostAlertId: lost.id,
      breedId: found.breedId,
      placeId: found.placeId || lost.placeId || null,
      locality: found.locality || lost.locality || null,
      locationKey,
      actorUsername: actorName,
      actorId: input.actor && input.actor.id,
    });
    const inserted = await env.DB.prepare(
      `INSERT OR IGNORE INTO activity_events
        (id, type, user_id, pet_id, idempotency_key, title, body, metadata, created_at)
       VALUES (?, 'lost_breed_match', ?, NULL, ?, ?, ?, ?, ?)`
    )
      .bind(key, recipientId, key, copy.title, copy.body, metadata, input.now)
      .run();
    if (!inserted || !inserted.meta || inserted.meta.changes < 1) continue;
    matched += 1;
    await ingestPushEvent(env, notifyUserPush, {
      kind: PUSH_KIND.LOST_BREED_MATCH,
      groupKey: lostBreedMatchGroupKey({
        recipientUserId: recipientId,
        lostAlertId: lost.id,
        breedId: found.breedId,
        lost,
        found,
      }),
      actorId: input.actor && input.actor.id,
      actorName,
      recipientId,
      targetId: found.id,
      foundAlertId: found.id,
      lostAlertId: lost.id,
      breedId: found.breedId,
      placeId: found.placeId || lost.placeId || null,
      locality: found.locality || lost.locality || null,
      idempotencyKey: lostBreedMatchPushIdempotencyKey({
        foundAlertId: found.id,
        lostAlertId: lost.id,
        recipientUserId: recipientId,
      }),
      now: input.now,
    });
  }
  return { matched };
}

// ============================================================
// MERCADO (productos y servicios) — cada usuario que publica
// obtiene automáticamente una "mini-tienda" (su propio perfil +
// sus publicaciones + reseñas agregadas), sin tabla de tiendas
// separada. Precio en "Patitas" (unidad interna, sin billetera
// real todavía). Preparado para agregar más adelante: pedidos,
// pagos, envíos y publicidad destacada (columna `featured`).
// ============================================================

function listingRow(r, viewerFavorited) {
  let images = [];
  try {
    images = JSON.parse(r.images || '[]');
  } catch {}
  return {
    id: r.id,
    userId: r.user_id,
    kind: r.kind, // 'product' | 'service'
    title: r.title,
    category: r.category,
    description: r.description || '',
    pricePatitas: r.price_patitas || 0,
    priceArs: r.price_ars ?? null,
    stock: r.stock ?? null,
    deliveryMethod: r.delivery_method || null,
    modality: r.modality || null,
    availability: r.availability || null,
    images,
    locality: r.locality,
    province: r.province || '',
    country: r.country || 'AR',
    lat: r.lat ?? null,
    lon: r.lon ?? null,
    status: r.status,
    featured: !!r.featured,
    viewsCount: r.views_count || 0,
    createdAt: r.created_at,
    renewedAt: r.renewed_at ?? null,
    bumpedAt: r.renewed_at || r.created_at,
    favoriteCount: r.favorite_count || 0,
    commentCount: r.comment_count || 0,
    isFavorited: !!viewerFavorited,
    username: r.username || null,
    userName: r.user_name || null,
    userAvatar: r.user_avatar || null,
    sellerRating: r.seller_rating != null ? Math.round(r.seller_rating * 10) / 10 : null,
    sellerReviewCount: r.seller_review_count || 0,
  };
}

const LISTING_SELECT = `
  SELECT l.*,
    (SELECT COUNT(*) FROM listing_favorites f WHERE f.listing_id = l.id) AS favorite_count,
    (SELECT COUNT(*) FROM listing_comments c WHERE c.listing_id = l.id) AS comment_count,
    u.username AS username, u.name AS user_name, u.avatar_url AS user_avatar,
    (SELECT AVG(rating) FROM seller_reviews sr WHERE sr.seller_user_id = l.user_id) AS seller_rating,
    (SELECT COUNT(*) FROM seller_reviews sr WHERE sr.seller_user_id = l.user_id) AS seller_review_count
  FROM listings l
  LEFT JOIN users u ON u.id = l.user_id
`;

async function attachFavoritedFlags(env, rows, viewerId) {
  if (!viewerId || rows.length === 0) return rows.map((r) => listingRow(r, false));
  const ids = rows.map((r) => r.id);
  const ph = ids.map(() => '?').join(',');
  const favs = await d1(env, `SELECT listing_id FROM listing_favorites WHERE user_id = ? AND listing_id IN (${ph})`, [viewerId, ...ids]);
  const favSet = new Set(favs.map((f) => f.listing_id));
  return rows.map((r) => listingRow(r, favSet.has(r.id)));
}

function pageRecommendationTypeLabel(type) {
  return type === 'protector' ? 'Bienestar Animal' : 'Empresa';
}

function stripAlertCoords(alert) {
  if (!alert) return alert;
  const { lat, lon, ...rest } = alert;
  return rest;
}

/**
 * Territorio y punto de referencia del visitante de Home.
 *
 * La identidad se busca en este orden, y ninguno de los pasos adivina:
 *   1. la que mandó el cliente, validada contra el catálogo;
 *   2. la identidad declarada en la cuenta (columna `place_id` de `users`);
 *   3. el texto guardado, sólo si resuelve a un único lugar.
 *
 * `lat`/`lng` son el centroide público del lugar que la app sincronizó, no la
 * posición del dispositivo: desde Fase 5 el cliente ya no manda la coordenada
 * real (ver lib/lastLocationSync.ts).
 */
async function loadViewerLastLocation(env, viewerId, body) {
  const requested = normalizeTerritory(body);
  if (!viewerId) return { lat: null, lng: null, locality: null, territory: requested };
  await ensureLastLocationSchema(env);
  const userColumns = await geoColumns(env, 'users');
  const declared = userColumns.includes('place_id') ? ', place_id' : '';
  const [users, personal] = await Promise.all([
    d1(env, `SELECT last_lat, last_lng, last_locality, location${declared} FROM users WHERE id = ?`, [viewerId]),
    d1(env, "SELECT locality FROM profiles WHERE account_id = ? AND type = 'personal' LIMIT 1", [viewerId]),
  ]);
  const u = users[0] || {};
  const locality = u.last_locality || personal[0]?.locality || u.location || null;
  return {
    lat: u.last_lat ?? null,
    lng: u.last_lng ?? null,
    locality,
    territory: requested
      || normalizeTerritory({ placeId: u.place_id })
      || territoryFromText(locality, null),
  };
}

/**
 * Condición territorial para el visitante: identidad si la hay, y si no el
 * texto guardado, que es lo único que queda cuando la ubicación de la cuenta
 * es texto libre anterior al catálogo.
 */
async function viewerTerritoryCondition(env, table, alias, viewer) {
  if (viewer.territory) return territoryCondition(env, table, alias, viewer.territory);
  return legacyTextCondition(alias, table, viewer.locality, null);
}

/**
 * Condición territorial para una consulta del cliente.
 *
 * Una app al día manda la identidad del GeoPlace que eligió la persona. Una
 * app vieja manda sólo el texto: se intenta resolverlo contra el catálogo y,
 * si queda ambiguo, se compara como texto. Las versiones anteriores tienen que
 * seguir funcionando igual que antes.
 */
async function requestTerritoryCondition(env, table, alias, body, locality, province) {
  const territory = normalizeTerritory(body) || territoryFromText(locality, province);
  if (territory) return territoryCondition(env, table, alias, territory);
  return legacyTextCondition(alias, table, locality, province);
}

async function loadAuthorLocationHints(env, userIds) {
  const hints = {};
  if (!userIds.length) return hints;
  const ph = userIds.map(() => '?').join(',');
  const [users, profiles] = await Promise.all([
    d1(env, `SELECT id, location, last_locality FROM users WHERE id IN (${ph})`, userIds),
    d1(env, `SELECT account_id, locality FROM profiles WHERE type = 'personal' AND account_id IN (${ph})`, userIds),
  ]);
  for (const u of users) {
    hints[u.id] = { location: u.location || '', locality: u.last_locality || null };
  }
  for (const p of profiles) {
    if (!hints[p.account_id]) hints[p.account_id] = { location: '', locality: null };
    if (p.locality) hints[p.account_id].locality = p.locality;
  }
  return hints;
}

async function loadHomeAlerts(env, viewerId, viewer, now) {
  const limit = 3;
  const conditions = ["(a.status IS NULL OR a.status = 'active')", 'a.resolved_at IS NULL'];
  const params = [];
  // FILTRO TERRITORIAL 1 y 2 (Home · alertas).
  const territorial = await viewerTerritoryCondition(env, 'alerts', 'a', viewer);
  const hasPoint = validLatLng(viewer.lat, viewer.lng);
  if (hasPoint) {
    const box = boundingBox(viewer.lat, viewer.lng, 10);
    if (territorial) {
      conditions.push(`((a.lat IS NOT NULL AND a.lat BETWEEN ? AND ? AND a.lon BETWEEN ? AND ?) OR ${territorial.sql})`);
      params.push(box.minLat, box.maxLat, box.minLng, box.maxLng, ...territorial.values);
    } else {
      conditions.push('a.lat IS NOT NULL AND a.lat BETWEEN ? AND ? AND a.lon BETWEEN ? AND ?');
      params.push(box.minLat, box.maxLat, box.minLng, box.maxLng);
    }
  } else if (territorial) {
    conditions.push(territorial.sql);
    params.push(...territorial.values);
  }
  const visibility = await alertVisibilitySql(env, 'a', now);
  const rows = await d1(
    env,
    `${ALERT_SELECT} WHERE ${conditions.join(' AND ')}${visibility.sql}
     ORDER BY COALESCE(a.renewed_at, a.created_at) DESC
     LIMIT 16`,
    [...params, ...visibility.values]
  );
  const filtered = rows.filter((r) => {
    if (hasPoint && validLatLng(r.lat, r.lon)) {
      // El radio métrico se refina acá, pero una fila que entró por identidad
      // territorial no se descarta por estar a más de 10 km del centroide.
      if (alertWithinRadiusKm({ lat: r.lat, lon: r.lon }, { lat: viewer.lat, lng: viewer.lng }, 10)) return true;
      return viewer.territory
        ? rowMatchesTerritory(r, 'alerts', viewer.territory)
        : localitiesMatch(r.locality, viewer.locality);
    }
    return true;
  }).slice(0, limit);
  const alerts = await attachLikedFlags(env, filtered, viewerId);
  return alerts.map(stripAlertCoords);
}

async function loadHomeAdoptions(env, viewer) {
  const conditions = [
    'p.archived_at IS NULL',
    "p.care_status = 'en_adopcion'",
    "pr.type = 'protector'",
  ];
  const params = [];
  // FILTRO TERRITORIAL 3 (Home · adopciones). Filtra por la página del refugio.
  const territorial = await viewerTerritoryCondition(env, 'profiles', 'pr', viewer);
  const scoped = !!territorial;
  if (territorial) {
    conditions.push(territorial.sql);
    params.push(...territorial.values);
  }
  let rows = await d1(
    env,
    `SELECT p.*, pr.id AS shelter_id, pr.name AS shelter_name, pr.username AS shelter_username,
            pr.avatar_url AS shelter_avatar, pr.location AS shelter_location, pr.locality AS shelter_locality
     FROM pets p
     INNER JOIN profiles pr ON pr.id = p.profile_id AND pr.type = 'protector'
     WHERE ${conditions.join(' AND ')}
     ORDER BY p.created_at DESC, p.id DESC
     LIMIT 2`,
    params
  );
  if (!rows.length && scoped) {
    rows = await d1(
      env,
      `SELECT p.*, pr.id AS shelter_id, pr.name AS shelter_name, pr.username AS shelter_username,
              pr.avatar_url AS shelter_avatar, pr.location AS shelter_location, pr.locality AS shelter_locality
       FROM pets p
       INNER JOIN profiles pr ON pr.id = p.profile_id AND pr.type = 'protector'
       WHERE p.archived_at IS NULL AND p.care_status = 'en_adopcion' AND pr.type = 'protector'
       ORDER BY p.created_at DESC, p.id DESC
       LIMIT 2`,
      []
    );
  }
  return rows.map((r) => ({
    ...petRow(r),
    source: 'protector_pet',
    shelterId: r.shelter_id,
    shelterName: r.shelter_name,
    shelterUsername: r.shelter_username,
    shelterAvatar: r.shelter_avatar || null,
    shelterLocation: r.shelter_location || null,
    shelterLocality: r.shelter_locality || null,
  }));
}

async function loadHomePageRecommendations(env, viewerId, locality) {
  const followed = viewerId
    ? await d1(env, "SELECT target_id FROM follows WHERE user_id = ? AND target_type = 'profile'", [viewerId])
    : [];
  const exclude = new Set(followed.map((r) => r.target_id));
  const conditions = ["pr.type IN ('protector', 'business')"];
  const params = [];
  if (viewerId) {
    conditions.push('pr.account_id != ?');
    params.push(viewerId);
  }
  const rows = await d1(
    env,
    `SELECT pr.id, pr.name, pr.username, pr.avatar_url, pr.type, pr.locality,
            (SELECT COUNT(*) FROM follows f WHERE f.target_type = 'profile' AND f.target_id = pr.id) AS follower_count,
            (SELECT MAX(created_at) FROM posts WHERE author_profile_id = pr.id) AS last_activity_at
     FROM profiles pr
     WHERE ${conditions.join(' AND ')}
     ORDER BY last_activity_at DESC, follower_count DESC
     LIMIT 24`,
    params
  );
  const ranked = rows
    .filter((r) => !exclude.has(r.id))
    .sort((a, b) => {
      const nearA = localitiesMatch(a.locality, locality) ? 0 : 1;
      const nearB = localitiesMatch(b.locality, locality) ? 0 : 1;
      if (nearA !== nearB) return nearA - nearB;
      const actA = a.last_activity_at || 0;
      const actB = b.last_activity_at || 0;
      if (actA !== actB) return actB - actA;
      return (b.follower_count || 0) - (a.follower_count || 0);
    })
    .slice(0, 8);
  return ranked.map((r) => ({
    id: r.id,
    name: r.name,
    username: r.username,
    avatarUrl: r.avatar_url || null,
    type: r.type,
    typeLabel: pageRecommendationTypeLabel(r.type),
    locality: r.locality || null,
  }));
}

async function handleDb(request, env, ctx) {
  const body = await request.json().catch(() => ({}));
  const action = clean(body.action, 40);
  const now = Date.now();

  // Estadísticas propias reemplazadas por Google Analytics 4:
  // responder sin lecturas ni escrituras en D1 para clientes en caché.
  if (action === 'adoptionsTrack') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (action === 'adoptionsAnalytics') {
    return json({ error: 'Panel de estadísticas deshabilitado' }, 410);
  }

  try {
    await ensureAuthSchema(env);
    await ensureProfilesSchema(env);
    await ensureActivityEventsSchema(env);
    await ensurePushSchema(env);
    await ensureLocationActorColumn(env);
    await ensureReelsSchema(env);
    await ensureStoriesSchema(env);
    await ensurePetHandleAliasSchema(env);
    await ensureAlertsSchema(env);
    await ensurePetTagsPublicCode(env);
    await ensureListingsContactSchema(env);
    flushDuePushBatches(env, notifyUserPush, now).catch(() => {});

    const publicReel = await handlePublicReelAction(env, body, json, clean, request, authUser);
    if (publicReel) return publicReel;

    const publicStory = await handlePublicStoryAction(env, body, json, clean, request, authUser);
    if (publicStory) return publicStory;

    const publicAdoption = await handlePublicAdoptionAction(env, request, body, action, now, adoptionDeps());
    if (publicAdoption) return publicAdoption;

    if (action === 'checkProfileUsername') {
      const username = clean(body.username, 20).toLowerCase();
      if (humanPetSuffixBlocked(username)) return json({ ok: true, available: false, reason: 'reserved_pet' });
      if (isReservedPublicUsername(username)) return json({ ok: true, available: false, reason: 'reserved' });
      if (!USERNAME_RE.test(username) || usernameLooksLikePhone(username)) {
        return json({ ok: true, available: false, reason: 'invalid' });
      }
      const taken = await usernameTaken(env, username, null);
      return json({ ok: true, available: !taken });
    }

    if (action === 'publicProfile') {
      const profileId = clean(body.profileId, 80);
      const username = clean(body.username, 20).toLowerCase();
      if (username && isReservedPublicUsername(username)) {
        return json({ error: 'Perfil no encontrado' }, 404);
      }
      if (username && !profileId && hasPetSuffix(username)) {
        const petHit = await findPetByHandleOrAlias(env, username);
        if (petHit) return json({ ok: true, kind: 'pet', pet: petRow(petHit) });
        return json({ error: 'Perfil no encontrado' }, 404);
      }
      let rows = profileId
        ? await d1(env, 'SELECT * FROM profiles WHERE id = ?', [profileId])
        : username
          ? await d1(env, 'SELECT * FROM profiles WHERE LOWER(username) = ?', [username])
          : [];
      if (!rows[0] && username && !profileId) {
        const users = await d1(env, 'SELECT * FROM users WHERE LOWER(username) = ?', [username]);
        if (!users[0]) {
          const petHit = await findPetByHandleOrAlias(env, username);
          if (petHit) return json({ ok: true, kind: 'pet', pet: petRow(petHit) });
          return json({ error: 'Perfil no encontrado' }, 404);
        }
        const u = users[0];
        const viewerId = await authUser(request, env, body);
        const [pets, followers, following] = await Promise.all([
          d1(env, 'SELECT * FROM pets WHERE user_id = ? AND archived_at IS NULL ORDER BY created_at ASC', [u.id]),
          d1(env, "SELECT COUNT(*) AS n FROM follows WHERE target_type = 'user' AND target_id = ?", [u.id]),
          viewerId
            ? d1(env, "SELECT 1 FROM follows WHERE user_id = ? AND target_type = 'user' AND target_id = ? LIMIT 1", [viewerId, u.id])
            : Promise.resolve([]),
        ]);
        return json({
          ok: true,
          profile: {
            id: `personal-${u.id}`,
            accountId: u.id,
            type: 'personal',
            name: u.name,
            username: u.username,
            avatar: u.avatar_url || null,
            bio: u.bio || '',
            location: u.location || '',
            phone: '',
            createdAt: u.created_at,
          },
          pets: pets.map(petRow),
          transferredPets: [],
          stats: {
            pets: pets.length,
            adoption: 0,
            adopted: 0,
            recovering: 0,
            followers: followers[0]?.n || 0,
          },
          isOwner: viewerId === u.id,
          isFollowing: following.length > 0,
        });
      }
      if (!rows[0]) return json({ error: 'Perfil no encontrado' }, 404);
      const pr = rows[0];
      const viewerId = await authUser(request, env, body);
      // Mascotas = todas las asociadas HOY a este perfil (profile_id),
      // sin importar care_status. Adoptados = transferencias históricas.
      const [pets, petCount, adopted, recovering, transferred, followers, following] = await Promise.all([
        d1(env, 'SELECT * FROM pets WHERE profile_id = ? AND archived_at IS NULL ORDER BY created_at DESC', [pr.id]),
        d1(env, 'SELECT COUNT(*) AS n FROM pets WHERE profile_id = ? AND archived_at IS NULL', [pr.id]),
        d1(env, 'SELECT COUNT(*) AS n FROM pet_transfers WHERE from_profile_id = ?', [pr.id]),
        d1(env, "SELECT COUNT(*) AS n FROM pets WHERE profile_id = ? AND archived_at IS NULL AND care_status = 'en_recuperacion'", [pr.id]),
        d1(
          env,
          `SELECT p.* FROM pet_transfers t
           JOIN pets p ON p.id = t.pet_id
           WHERE t.from_profile_id = ?
           ORDER BY t.created_at DESC`,
          [pr.id]
        ),
        d1(env, "SELECT COUNT(*) AS n FROM follows WHERE target_type = 'profile' AND target_id = ?", [pr.id]),
        viewerId
          ? d1(env, "SELECT 1 FROM follows WHERE user_id = ? AND target_type = 'profile' AND target_id = ? LIMIT 1", [viewerId, pr.id])
          : Promise.resolve([]),
      ]);
      const petsN = petCount[0]?.n || 0;
      const recoveringN = recovering[0]?.n || 0;
      return json({
        ok: true,
        profile: profileRow(pr, { includeAdoptionContact: viewerId === pr.account_id }),
        pets: pets.map(petRow),
        transferredPets: transferred.map(petRow),
        stats: {
          pets: petsN,
          adoption: Math.max(0, petsN - recoveringN),
          adopted: adopted[0]?.n || 0,
          recovering: recoveringN,
          followers: followers[0]?.n || 0,
        },
        isOwner: viewerId === pr.account_id,
        isFollowing: following.length > 0,
      });
    }

    if (action === 'profilePosts') {
      const profileId = clean(body.profileId, 80);
      if (!profileId) return json({ error: 'Falta el perfil' }, 400);
      const rows = await d1(env, `${POST_SELECT} WHERE p.author_profile_id = ? ORDER BY p.created_at DESC LIMIT 60`, [profileId]);
      return json({ ok: true, posts: rows.map(postRow) });
    }

    // ---------- Lecturas públicas ----------

    if (action === 'health') {
      await d1(env, 'SELECT 1');
      return json({ ok: true, provider: 'd1-worker' });
    }

    if (action === 'feed') {
      const before = Number(body.before) || now + 1000;
      const limit = Math.min(Number(body.limit) || 10, 30);
      const rows = await d1(env, `${POST_SELECT} WHERE p.created_at < ? ORDER BY p.created_at DESC LIMIT ?`, [before, limit]);
      return json({ ok: true, posts: rows.map(postRow) });
    }

    if (action === 'updateLastLocation') {
      const userId = await authUser(request, env, body);
      if (!userId) return json({ error: 'Sesión inválida' }, 401);
      await ensureLastLocationSchema(env);
      const lat = body.lat == null || body.lat === '' ? null : Number(body.lat);
      const lng = body.lng == null || body.lng === '' ? null : Number(body.lng);
      const locality = clean(body.locality, 100) || null;
      if (lat != null || lng != null) {
        if (!validLatLng(lat, lng)) return json({ error: 'Ubicación inválida' }, 400);
      }
      if (lat == null && lng == null && !locality) return json({ ok: true, updated: false });
      const rows = await d1(env, 'SELECT last_lat, last_lng, last_locality, last_location_updated_at FROM users WHERE id = ?', [userId]);
      const prev = rows[0]
        ? parseLastLocation({
            lat: rows[0].last_lat,
            lng: rows[0].last_lng,
            locality: rows[0].last_locality,
            updatedAt: rows[0].last_location_updated_at,
            source: 'cache',
          })
        : null;
      const next = { lat: lat ?? null, lng: lng ?? null, locality };
      if (!shouldWriteLastLocation(prev, next, now)) {
        return json({ ok: true, updated: false });
      }
      await d1(
        env,
        'UPDATE users SET last_lat = ?, last_lng = ?, last_locality = ?, last_location_updated_at = ? WHERE id = ?',
        [lat, lng, locality, now, userId]
      );
      return json({ ok: true, updated: true });
    }

    if (action === 'homeFeed') {
      const viewerId = await authUser(request, env, body);
      const before = Number(body.before) || now + 1000;
      const limit = Math.min(Number(body.limit) || 10, 30);
      const includeModules = body.includeModules !== false && !body.before;
      if (territoryRejected(body)) return json({ error: 'Esa ubicación no está en el catálogo' }, 400);
      const viewer = await loadViewerLastLocation(env, viewerId, body);
      const rows = await d1(env, `${POST_SELECT} WHERE p.created_at < ? ORDER BY p.created_at DESC LIMIT ?`, [before, limit]);
      const pageIds = new Set(rows.map((r) => r.id));
      let viralRows = [];
      if (includeModules) {
        const weekAgo = now - 7 * 24 * 60 * 60 * 1000;
        const recent = await d1(
          env,
          `${POST_SELECT} WHERE p.created_at > ? ORDER BY p.created_at DESC LIMIT 24`,
          [weekAgo]
        );
        const viralIds = pickTrendingPostIds(
          recent.map((r) => ({
            id: r.id,
            createdAt: r.created_at,
            likeCount: r.like_count || 0,
            commentCount: r.comment_count || 0,
          })),
          now,
          4
        );
        viralRows = recent.filter((r) => viralIds.includes(r.id) && !pageIds.has(r.id));
      }
      const mergedRows = [...rows, ...viralRows];
      const authorHints = await loadAuthorLocationHints(env, [...new Set(mergedRows.map((r) => r.user_id).filter(Boolean))]);
      const posts = mergedRows.map(postRow);
      const rankable = mergedRows.map((r) => ({
        id: r.id,
        createdAt: r.created_at,
        likeCount: r.like_count || 0,
        commentCount: r.comment_count || 0,
        authorLocality: authorHints[r.user_id]?.locality || null,
        authorLocationText: authorHints[r.user_id]?.location || null,
      }));
      const nearbyPostIds = pickLocalityRelevantPostIds(rankable, viewer.locality);
      const trendingPostIds = pickTrendingPostIds(rankable, now);
      let storyRail = [];
      let alerts = [];
      let pageRecommendations = [];
      let adoptions = [];
      let reels = [];
      if (includeModules) {
        const identity = viewerId
          ? await currentIdentity(env, viewerId, body, clean)
          : { authorUserId: null, authorProfileId: null, authorProfileType: 'personal', authorPetId: null };
        const extras = await Promise.allSettled([
          loadStoryRail(env, viewerId, identity, now),
          loadHomeAlerts(env, viewerId, viewer, now),
          loadHomePageRecommendations(env, viewerId, viewer.locality),
          loadHomeAdoptions(env, viewer),
          loadReadyReels(env, viewerId, 2),
        ]);
        storyRail = extras[0].status === 'fulfilled' ? extras[0].value || [] : [];
        alerts = extras[1].status === 'fulfilled' ? extras[1].value || [] : [];
        pageRecommendations = extras[2].status === 'fulfilled' ? extras[2].value || [] : [];
        adoptions = extras[3].status === 'fulfilled' ? extras[3].value || [] : [];
        reels = extras[4].status === 'fulfilled' ? extras[4].value || [] : [];
      }
      return json({
        ok: true,
        posts,
        nearbyPostIds, // locality-relevant ids, not a 10 km metric
        trendingPostIds,
        storyRail,
        alerts,
        pageRecommendations,
        adoptions,
        reels,
        nextCursor: rows.length ? rows[rows.length - 1].created_at : undefined,
        hasMore: rows.length >= limit,
      });
    }

    if (action === 'petPosts') {
      const petId = clean(body.petId, 80);
      const found = await d1(env, 'SELECT id FROM pets WHERE id = ? OR LOWER(username) = LOWER(?) LIMIT 1', [petId, petId]);
      const realId = found[0]?.id || petId;
      const rows = await d1(env, `${POST_SELECT} WHERE p.pet_id = ? ORDER BY p.created_at DESC LIMIT 60`, [realId]);
      return json({ ok: true, posts: rows.map(postRow) });
    }

    if (action === 'userPosts') {
      const targetId = clean(body.targetUserId, 80);
      const rows = await d1(env, `${POST_SELECT} WHERE p.user_id = ? ORDER BY p.created_at DESC LIMIT 60`, [targetId]);
      return json({ ok: true, posts: rows.map(postRow) });
    }

    if (action === 'postDetail') {
      const postId = clean(body.postId, 80);
      const [posts, comments] = await Promise.all([
        d1(env, `${POST_SELECT} WHERE p.id = ?`, [postId]),
        d1(
          env,
          `SELECT c.*, u.username, u.name AS user_name, u.avatar_url
           FROM comments c LEFT JOIN users u ON u.id = c.user_id
           WHERE c.post_id = ? ORDER BY c.created_at DESC, c.id DESC LIMIT 200`,
          [postId]
        ),
      ]);
      if (!posts[0]) return json({ error: 'Publicación no encontrada' }, 404);
      return json({
        ok: true,
        post: postRow(posts[0]),
        comments: comments.map((c) => ({
          id: c.id, userId: c.user_id, username: c.username || 'usuario', userName: c.user_name || 'Usuario',
          avatarUrl: c.avatar_url || null, text: c.text, createdAt: c.created_at,
        })),
      });
    }

    if (action === 'userProfile') {
      const targetId = clean(body.targetUserId, 80);
      const [users, pets, postCount, followerCount, profiles] = await Promise.all([
        d1(env, 'SELECT id, username, name, avatar_url, bio, location, verified_phone, created_at FROM users WHERE id = ?', [targetId]),
        d1(env, 'SELECT * FROM pets WHERE user_id = ? AND archived_at IS NULL ORDER BY created_at ASC', [targetId]),
        d1(env, 'SELECT COUNT(*) AS n FROM posts WHERE user_id = ?', [targetId]),
        d1(env, "SELECT COUNT(*) AS n FROM follows WHERE target_type = 'user' AND target_id = ?", [targetId]),
        d1(env, "SELECT * FROM profiles WHERE account_id = ? AND type != 'personal' ORDER BY created_at ASC", [targetId]),
      ]);
      if (!users[0]) return json({ error: 'Usuario no encontrado' }, 404);
      const u = users[0];
      return json({
        ok: true,
        user: { id: u.id, username: u.username, name: u.name, avatarUrl: u.avatar_url || null, bio: u.bio || '', location: u.location || '', verifiedPhone: u.verified_phone || null },
        pets: pets.map(petRow),
        profiles: profiles.map(profileRow),
        stats: { posts: postCount[0].n, followers: followerCount[0].n },
      });
    }

    if (action === 'petProfile') {
      const petId = clean(body.petId, 80);
      let pets = await d1(env, 'SELECT * FROM pets WHERE id = ? OR LOWER(username) = LOWER(?) LIMIT 1', [petId, petId]);
      if (!pets[0]) {
        const aliased = await findPetByHandleOrAlias(env, petId);
        pets = aliased ? [aliased] : [];
      }
      if (!pets[0]) return json({ error: 'Mascota no encontrada' }, 404);
      const pet = pets[0];
      const [owners, postCount, followerCount, shelterRows] = await Promise.all([
        d1(env, 'SELECT * FROM users WHERE id = ?', [pet.user_id]),
        d1(env, 'SELECT COUNT(*) AS n FROM posts WHERE pet_id = ?', [pet.id]),
        d1(env, "SELECT COUNT(*) AS n FROM follows WHERE target_type = 'pet' AND target_id = ?", [pet.id]),
        pet.profile_id
          ? d1(env, "SELECT * FROM profiles WHERE id = ? AND type = 'protector'", [pet.profile_id])
          : Promise.resolve([]),
      ]);
      const ownerRow = owners[0] || null;
      const shelter = shelterRows[0] ? profileRow(shelterRows[0], { includeAdoptionContact: true }) : null;
      const source = contactSourceForPet({
        petProfileId: pet.profile_id,
        page: shelter,
        user: ownerRow
          ? {
              id: ownerRow.id,
              username: ownerRow.username,
              name: ownerRow.name,
              avatarUrl: ownerRow.avatar_url || null,
              contactWhatsapp: ownerRow.contact_whatsapp,
              contactPhone: ownerRow.contact_phone,
              petContactVisible: ownerRow.pet_contact_visible,
              verifiedPhone: ownerRow.verified_phone,
            }
          : null,
      });
      const ownerContact = publicOwnerContactPayload(source);
      return json({
        ok: true,
        pet: petRow(pet),
        owner: ownerRow
          ? {
              id: ownerRow.id,
              username: ownerRow.username,
              name: ownerRow.name,
              avatarUrl: ownerRow.avatar_url || null,
              verified: false,
            }
          : null,
        shelter: shelterRows[0] ? publicPetProfileShelter(profileRow(shelterRows[0])) : null,
        ownerContact,
        stats: { posts: postCount[0].n, followers: followerCount[0].n },
      });
    }

    if (action === 'search') {
      const q = `%${clean(body.q, 40).toLowerCase()}%`;
      const [pets, users] = await Promise.all([
        d1(env, 'SELECT * FROM pets WHERE archived_at IS NULL AND (LOWER(name) LIKE ? OR LOWER(breed) LIKE ? OR LOWER(species) LIKE ? OR LOWER(username) LIKE ?) LIMIT 20', [q, q, q, q]),
        d1(env, 'SELECT id, username, name, avatar_url FROM users WHERE LOWER(username) LIKE ? OR LOWER(name) LIKE ? LIMIT 20', [q, q]),
      ]);
      return json({ ok: true, pets: pets.map(petRow), users: users.map((u) => ({ id: u.id, username: u.username, name: u.name, avatarUrl: u.avatar_url || null })) });
    }

    if (action === 'checkPetUsername') {
      const raw = clean(body.username, 24);
      const excludeId = clean(body.excludePetId, 80) || null;
      const username = parsePetUsernameInput(raw)
        || parsePetUsernameInput(`${suggestPetUsernameBase(raw)}.pet`);
      if (!username || !isValidPetUsername(username)) {
        const suggestion = await suggestFreePetUsername(env, suggestPetUsernameBase(raw), excludeId);
        return json({ ok: true, available: false, reason: 'invalid', suggestion });
      }
      const taken = await usernameTaken(env, username, null, null, excludeId);
      if (!taken) return json({ ok: true, available: true, suggestion: username });
      const suggestion = await suggestFreePetUsername(env, suggestPetUsernameBase(username), excludeId);
      return json({ ok: true, available: false, reason: 'taken', suggestion });
    }
    if (action === 'featuredPets') {
      const rows = await d1(env, 'SELECT * FROM pets WHERE archived_at IS NULL ORDER BY created_at DESC LIMIT 20');
      return json({ ok: true, pets: rows.map(petRow) });
    }

    // Discovery de adopción (fuente A): mascotas de protectoras/refugios
    // en_adopcion. Fuente B (alertas) queda para más adelante.
    // Lectura pública; no crea tablas ni índices nuevos.
    if (action === 'adoptionFeed') {
      if (territoryRejected(body)) return json({ error: 'Esa ubicación no está en el catálogo' }, 400);
      const locality = clean(body.locality, 100);
      const species = clean(body.species, 20).toLowerCase();
      const size = normalizeSize(body.size);
      const sexParsed = parsePetSex(body.sex === 'todos' ? null : body.sex);
      const sex = sexParsed.ok ? sexParsed.value : '';
      const before = Number(body.before) || now + 1000;
      const limit = Math.min(Number(body.limit) || 8, 20);

      const conditions = [
        'p.archived_at IS NULL',
        "p.care_status = 'en_adopcion'",
        "pr.type = 'protector'",
      ];
      const params = [];
      if (species === 'perro' || species === 'gato') {
        conditions.push('p.species = ?');
        params.push(species);
      } else if (species === 'otro') {
        conditions.push("p.species != 'perro' AND p.species != 'gato'");
      }
      if (size) {
        conditions.push('p.size = ?');
        params.push(size);
      }
      if (sex) {
        conditions.push("LOWER(COALESCE(p.sex, '')) = ?");
        params.push(sex);
      }
      // FILTRO TERRITORIAL 4 (búsqueda de adopción).
      const territorial = await requestTerritoryCondition(env, 'profiles', 'pr', body, locality);
      if (territorial) {
        conditions.push(territorial.sql);
        params.push(...territorial.values);
      }
      conditions.push('p.created_at < ?');
      params.push(before);

      const rows = await d1(
        env,
        `SELECT p.*, pr.id AS shelter_id, pr.name AS shelter_name, pr.username AS shelter_username,
                pr.avatar_url AS shelter_avatar, pr.location AS shelter_location, pr.locality AS shelter_locality
         FROM pets p
         INNER JOIN profiles pr ON pr.id = p.profile_id AND pr.type = 'protector'
         WHERE ${conditions.join(' AND ')}
         ORDER BY p.created_at DESC, p.id DESC
         LIMIT ?`,
        [...params, limit + 1]
      );
      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      return json({
        ok: true,
        items: page.map((r) => ({
          ...petRow(r),
          source: 'protector_pet',
          shelterId: r.shelter_id,
          shelterName: r.shelter_name,
          shelterUsername: r.shelter_username,
          shelterAvatar: r.shelter_avatar || null,
          shelterLocation: r.shelter_location || null,
          shelterLocality: r.shelter_locality || null,
        })),
        hasMore,
      });
    }

    if (action === 'adoptionContact') {
      const petId = clean(body.petId, 80);
      if (!petId) return json({ error: 'Falta la mascota' }, 400);
      const pets = await d1(
        env,
        'SELECT id, profile_id, name, username FROM pets WHERE id = ? OR LOWER(username) = LOWER(?) LIMIT 1',
        [petId, petId]
      );
      if (!pets[0] || !pets[0].profile_id) return json({ error: 'Mascota no encontrada' }, 404);
      const prs = await d1(
        env,
        "SELECT id, type, adoption_whatsapp, adoption_phone FROM profiles WHERE id = ? AND type = 'protector' LIMIT 1",
        [pets[0].profile_id]
      );
      if (!prs[0]) return json({ error: 'Esta mascota no pertenece a un refugio' }, 404);
      return json({
        ok: true,
        petId: pets[0].id,
        petName: pets[0].name,
        petUsername: pets[0].username || null,
        shelterProfileId: prs[0].id,
        adoptionWhatsapp: prs[0].adoption_whatsapp || null,
        adoptionPhone: prs[0].adoption_phone || null,
      });
    }

    if (action === 'comments') {
      const postId = clean(body.postId, 80);
      const rows = await d1(
        env,
        `SELECT c.*, u.username, u.name AS user_name, u.avatar_url
         FROM comments c LEFT JOIN users u ON u.id = c.user_id
         WHERE c.post_id = ? ORDER BY c.created_at DESC, c.id DESC LIMIT 200`,
        [postId]
      );
      return json({
        ok: true,
        comments: rows.map((c) => ({
          id: c.id, userId: c.user_id, username: c.username || 'usuario', userName: c.user_name || 'Usuario',
          avatarUrl: c.avatar_url || null, text: c.text, createdAt: c.created_at,
        })),
      });
    }

    // ---------- Tiempo real (lecturas incrementales) ----------

    if (action === 'updates') {
      const since = Number(body.since) || 0;
      const exclude = clean(body.excludeUserId, 80);
      const rows = await d1(env, 'SELECT COUNT(*) AS n, MAX(created_at) AS latest FROM posts WHERE created_at > ? AND user_id != ?', [since, exclude]);
      return json({ ok: true, newPosts: rows[0].n, latest: rows[0].latest || since });
    }

    if (action === 'feedSince') {
      const since = Number(body.since) || 0;
      const exclude = clean(body.excludeUserId, 80);
      const rows = await d1(env, `${POST_SELECT} WHERE p.created_at > ? AND p.user_id != ? ORDER BY p.created_at DESC LIMIT 30`, [since, exclude]);
      return json({ ok: true, posts: rows.map(postRow) });
    }

    if (action === 'postUpdates') {
      const postId = clean(body.postId, 80);
      const since = Number(body.since) || 0;
      const [counts, newComments] = await Promise.all([
        d1(env, 'SELECT (SELECT COUNT(*) FROM likes WHERE post_id = ?) AS likes, (SELECT COUNT(*) FROM comments WHERE post_id = ?) AS comments', [postId, postId]),
        d1(env, `SELECT c.*, u.username, u.name AS user_name, u.avatar_url FROM comments c LEFT JOIN users u ON u.id = c.user_id WHERE c.post_id = ? AND c.created_at > ? ORDER BY c.created_at DESC, c.id DESC LIMIT 50`, [postId, since]),
      ]);
      return json({
        ok: true,
        likeCount: counts[0].likes,
        commentCount: counts[0].comments,
        newComments: newComments.map((c) => ({
          id: c.id, userId: c.user_id, username: c.username || 'usuario', userName: c.user_name || 'Usuario',
          avatarUrl: c.avatar_url || null, text: c.text, createdAt: c.created_at,
        })),
      });
    }

    if (action === 'counts') {
      const ids = Array.isArray(body.postIds) ? body.postIds.slice(0, 30).map((x) => clean(x, 80)).filter(Boolean) : [];
      if (ids.length === 0) return json({ ok: true, counts: {} });
      const ph = ids.map(() => '?').join(',');
      const [likeRows, commentRows] = await Promise.all([
        d1(env, `SELECT post_id, COUNT(*) AS n FROM likes WHERE post_id IN (${ph}) GROUP BY post_id`, ids),
        d1(env, `SELECT post_id, COUNT(*) AS n FROM comments WHERE post_id IN (${ph}) GROUP BY post_id`, ids),
      ]);
      const counts = {};
      ids.forEach((id) => (counts[id] = { likes: 0, comments: 0 }));
      likeRows.forEach((r) => (counts[r.post_id] = { ...counts[r.post_id], likes: r.n }));
      commentRows.forEach((r) => (counts[r.post_id] = { ...(counts[r.post_id] || { likes: 0 }), comments: r.n }));
      return json({ ok: true, counts });
    }

    // ---------- Alertas (animales perdidos/encontrados) ----------
    // Lectura pública, filtrada por localidad; la sesión es opcional
    // (si viene token, se marca isLiked correctamente por usuario).
    if (action === 'alertsFeed') {
      if (territoryRejected(body)) return json({ error: 'Esa ubicación no está en el catálogo' }, 400);
      const locality = clean(body.locality, 100);
      const province = clean(body.province, 100);
      // FILTRO TERRITORIAL 5 (feed de alertas).
      const territorial = await requestTerritoryCondition(env, 'alerts', 'a', body, locality, province);
      if (!territorial) return json({ error: 'Falta la localidad' }, 400);
      const before = Number(body.before) || now + 1000;
      const limit = Math.min(Number(body.limit) || 10, 30);
      const viewerId = await authUser(request, env, body);
      const matchType = clean(body.type, 20);
      const matchBreedId = clean(body.breedId, 40);
      const extraSql = `${matchType === 'found' ? " AND a.type = 'found'" : ''}${matchBreedId ? ' AND a.breed_id = ?' : ''}`;
      const extraValues = matchBreedId ? [matchBreedId] : [];
      const visibility = await alertVisibilitySql(env, 'a', now);
      const rows = await d1(
        env,
        `${ALERT_SELECT} WHERE ${territorial.sql}
           AND (a.status IS NULL OR a.status = 'active')
           AND a.resolved_at IS NULL
           ${visibility.sql}
           AND COALESCE(a.renewed_at, a.created_at) < ?
           ${extraSql}
         ORDER BY COALESCE(a.renewed_at, a.created_at) DESC
         LIMIT ?`,
        [...territorial.values, ...visibility.values, before, ...extraValues, limit + 1]
      );
      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      const alerts = await attachLikedFlags(env, page, viewerId);
      return json({ ok: true, alerts, hasMore });
    }

    if (action === 'alertDetail') {
      const alertId = clean(body.alertId, 80);
      const viewerId = await authUser(request, env, body);
      const rows = await d1(env, `${ALERT_SELECT} WHERE a.id = ?`, [alertId]);
      if (!rows[0]) return json({ error: 'Alerta no encontrada' }, 404);
      const [alert] = await attachLikedFlags(env, rows, viewerId);
      return json({ ok: true, alert });
    }

    if (action === 'alertComments') {
      const alertId = clean(body.alertId, 80);
      const rows = await d1(
        env,
        `SELECT c.*, u.username, u.name AS user_name, u.avatar_url
         FROM alert_comments c LEFT JOIN users u ON u.id = c.user_id
         WHERE c.alert_id = ? ORDER BY c.created_at ASC LIMIT 200`,
        [alertId]
      );
      return json({
        ok: true,
        comments: rows.map((c) => ({
          id: c.id, userId: c.user_id, username: c.username || 'usuario', userName: c.user_name || 'Usuario',
          avatarUrl: c.avatar_url || null, text: c.text, createdAt: c.created_at,
        })),
      });
    }

    if (action === 'alertAdoptionContact') {
      const alertId = clean(body.alertId, 80);
      if (!alertId) return json({ error: 'Falta la alerta' }, 400);
      const rows = await d1(env, 'SELECT * FROM alerts WHERE id = ?', [alertId]);
      if (!rows[0]) return json({ error: 'Alerta no encontrada' }, 404);
      if (rows[0].type !== 'adoption') return json({ error: 'Esta alerta no es de adopción' }, 400);
      const alert = rows[0];
      let shelterProfileId = null;
      let adoptionWhatsapp = alert.contact_whatsapp || null;
      let adoptionPhone = alert.contact_phone || null;
      const profileId = alert.author_profile_id;
      if (profileId) {
        const prs = await d1(
          env,
          "SELECT id, type, adoption_whatsapp, adoption_phone FROM profiles WHERE id = ? AND type = 'protector' LIMIT 1",
          [profileId]
        );
        if (prs[0]) {
          shelterProfileId = prs[0].id;
          adoptionWhatsapp = prs[0].adoption_whatsapp || null;
          adoptionPhone = prs[0].adoption_phone || null;
        }
      }
      return json({
        ok: true,
        alertId: alert.id,
        petName: alert.pet_name || null,
        shelterProfileId,
        adoptionWhatsapp,
        adoptionPhone,
      });
    }

    // ---------- Mercado (productos y servicios) ----------
    // Lectura pública; sesión opcional (isFavorited correcto si hay token).
    // `section` ajusta el orden/filtro: 'nearby' (localidad), 'featured'
    // (destacados, con fallback a recientes), 'top_rated' (mejor valorados),
    // o el valor por defecto (recién publicados).
    if (action === 'listingsFeed') {
      if (territoryRejected(body)) return json({ error: 'Esa ubicación no está en el catálogo' }, 400);
      const kind = body.kind === 'service' ? 'service' : 'product';
      const locality = clean(body.locality, 100);
      const province = clean(body.province, 100);
      const category = clean(body.category, 40);
      const section = clean(body.section, 20) || 'recent';
      const q = clean(body.q, 80).toLowerCase();
      const before = Number(body.before) || now + 1000;
      const limit = Math.min(Number(body.limit) || 10, 30);
      const viewerId = await authUser(request, env, body);

      const conditions = ["l.status = 'active'", 'l.kind = ?'];
      const params = [kind];
      if (category) {
        conditions.push('l.category = ?');
        params.push(category);
      }
      if (q) {
        conditions.push('(LOWER(l.title) LIKE ? OR LOWER(l.description) LIKE ?)');
        params.push(`%${q}%`, `%${q}%`);
      }
      // FILTRO TERRITORIAL 6 (Mercado · sección "cerca").
      if (section === 'nearby') {
        const territorial = await requestTerritoryCondition(env, 'listings', 'l', body, locality, province);
        if (territorial) {
          conditions.push(territorial.sql);
          params.push(...territorial.values);
        }
      }
      conditions.push('COALESCE(l.renewed_at, l.created_at) < ?');
      params.push(before);

      let orderBy = 'COALESCE(l.renewed_at, l.created_at) DESC';
      if (section === 'featured') orderBy = 'l.featured DESC, COALESCE(l.renewed_at, l.created_at) DESC';
      if (section === 'top_rated') orderBy = 'seller_rating DESC, COALESCE(l.renewed_at, l.created_at) DESC';

      const sql = `${LISTING_SELECT} WHERE ${conditions.join(' AND ')} ORDER BY ${orderBy} LIMIT ?`;
      params.push(limit + 1);
      const rows = await d1(env, sql, params);
      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      const listings = await attachFavoritedFlags(env, page, viewerId);
      return json({ ok: true, listings, hasMore });
    }

    if (action === 'listingDetail') {
      const listingId = clean(body.listingId, 80);
      const viewerId = await authUser(request, env, body);
      const rows = await d1(env, `${LISTING_SELECT} WHERE l.id = ?`, [listingId]);
      if (!rows[0]) return json({ error: 'Publicación no encontrada' }, 404);
      const [listing] = await attachFavoritedFlags(env, rows, viewerId);
      return json({ ok: true, listing });
    }

    if (action === 'listingContact') {
      const listingId = clean(body.listingId, 80);
      const rows = await d1(env, `${LISTING_SELECT} WHERE l.id = ?`, [listingId]);
      if (!rows[0]) return json({ error: 'Publicación no encontrada' }, 404);
      const seller = await d1(env, 'SELECT verified_phone FROM users WHERE id = ?', [rows[0].user_id]);
      const method = rows[0].contact_method === 'whatsapp' || rows[0].contact_method === 'phone' ? rows[0].contact_method : null;
      const value = normalizePhone(rows[0].contact_value || '') || null;
      const fallbackPhone = normalizePhone(seller[0]?.verified_phone || '') || null;
      return json({
        ok: true,
        contactMethod: method,
        contactValue: value,
        fallbackPhone,
        title: rows[0].title || null,
      });
    }

    if (action === 'listingComments') {
      const listingId = clean(body.listingId, 80);
      const rows = await d1(
        env,
        `SELECT c.*, u.username, u.name AS user_name, u.avatar_url
         FROM listing_comments c LEFT JOIN users u ON u.id = c.user_id
         WHERE c.listing_id = ? ORDER BY c.created_at ASC LIMIT 200`,
        [listingId]
      );
      return json({
        ok: true,
        comments: rows.map((c) => ({
          id: c.id, userId: c.user_id, username: c.username || 'usuario', userName: c.user_name || 'Usuario',
          avatarUrl: c.avatar_url || null, text: c.text, createdAt: c.created_at,
        })),
      });
    }

    if (action === 'listingView') {
      const listingId = clean(body.listingId, 80);
      if (listingId) await d1(env, 'UPDATE listings SET views_count = views_count + 1 WHERE id = ?', [listingId]).catch(() => {});
      return json({ ok: true });
    }

    if (action === 'sellerProfile') {
      const targetId = clean(body.targetUserId, 80);
      const [users, productCount, serviceCount, reviewStats, followerCount] = await Promise.all([
        d1(env, 'SELECT id, username, name, avatar_url, bio, location FROM users WHERE id = ?', [targetId]),
        d1(env, "SELECT COUNT(*) AS n FROM listings WHERE user_id = ? AND kind = 'product' AND status = 'active'", [targetId]),
        d1(env, "SELECT COUNT(*) AS n FROM listings WHERE user_id = ? AND kind = 'service' AND status = 'active'", [targetId]),
        d1(env, 'SELECT AVG(rating) AS avg_rating, COUNT(*) AS n FROM seller_reviews WHERE seller_user_id = ?', [targetId]),
        d1(env, "SELECT COUNT(*) AS n FROM follows WHERE target_type = 'user' AND target_id = ?", [targetId]),
      ]);
      if (!users[0]) return json({ error: 'Vendedor no encontrado' }, 404);
      const u = users[0];
      return json({
        ok: true,
        seller: { id: u.id, username: u.username, name: u.name, avatarUrl: u.avatar_url || null, bio: u.bio || '', location: u.location || '' },
        stats: {
          products: productCount[0].n,
          services: serviceCount[0].n,
          rating: reviewStats[0].avg_rating != null ? Math.round(reviewStats[0].avg_rating * 10) / 10 : null,
          reviewCount: reviewStats[0].n,
          followers: followerCount[0].n,
        },
      });
    }

    if (action === 'sellerListings') {
      const targetId = clean(body.targetUserId, 80);
      const kind = body.kind === 'service' ? 'service' : 'product';
      const viewerId = await authUser(request, env, body);
      const rows = await d1(
        env,
        `${LISTING_SELECT} WHERE l.user_id = ? AND l.kind = ? AND l.status = 'active' ORDER BY COALESCE(l.renewed_at, l.created_at) DESC LIMIT 60`,
        [targetId, kind]
      );
      const listings = await attachFavoritedFlags(env, rows, viewerId);
      return json({ ok: true, listings });
    }

    if (action === 'sellerReviews') {
      const targetId = clean(body.targetUserId, 80);
      const rows = await d1(
        env,
        `SELECT sr.*, u.username, u.name AS user_name, u.avatar_url
         FROM seller_reviews sr LEFT JOIN users u ON u.id = sr.reviewer_user_id
         WHERE sr.seller_user_id = ? ORDER BY sr.created_at DESC LIMIT 100`,
        [targetId]
      );
      return json({
        ok: true,
        reviews: rows.map((r) => ({
          id: r.id, rating: r.rating, text: r.text || '', createdAt: r.created_at,
          username: r.username || 'usuario', userName: r.user_name || 'Usuario', avatarUrl: r.avatar_url || null,
        })),
      });
    }

    // ---------- Chapitas QR (links de invitación para registrar mascotas) ----------
    // Público: cualquiera que escanee una chapita puede consultar su estado,
    // incluso sin haber iniciado sesión todavía (primera vez que se escanea).
    if (action === 'tagStatus') {
      const code = parseIncomingTagCode(body.code);
      if (!code) return json({ error: 'Código inválido' }, 400);
      const rows = await d1(env, 'SELECT * FROM pet_tags WHERE CAST(code AS TEXT) = ? OR public_code = ?', [code, code]);
      if (!rows[0]) return json({ ok: true, exists: false });
      const tag = rows[0];
      if (tag.status === 'claimed' && tag.pet_id) {
        const pets = await d1(env, 'SELECT * FROM pets WHERE id = ?', [tag.pet_id]);
        return json({ ok: true, exists: true, status: 'claimed', pet: pets[0] ? petRow(pets[0]) : null });
      }
      return json({ ok: true, exists: true, status: 'unclaimed' });
    }

    // ---------- Compartir ubicación (público, con consentimiento GPS del visitante) ----------
    // El navegador siempre pide permiso visible antes de dar la ubicación;
    // este endpoint solo recibe el resultado YA consentido y lo envía por SMS
    // al dueño de la mascota (su teléfono verificado).
    if (action === 'shareLocation') {
      const petRef = clean(body.petId, 80);
      const lat = Number(body.lat);
      const lon = Number(body.lon);
      const accuracy = body.accuracy != null ? Number(body.accuracy) : null;
      if (!petRef || !Number.isFinite(lat) || !Number.isFinite(lon)) {
        return json({ error: 'Faltan datos de ubicación' }, 400);
      }
      if (Math.abs(lat) > 90 || Math.abs(lon) > 180) {
        return json({ error: 'Coordenadas inválidas' }, 400);
      }

      const pets = await d1(
        env,
        'SELECT id, name, user_id FROM pets WHERE id = ? OR LOWER(username) = LOWER(?) LIMIT 1',
        [petRef, petRef]
      );
      if (!pets[0]) return json({ error: 'Mascota no encontrada' }, 404);
      const pet = pets[0];

      const ip = request.headers.get('CF-Connecting-IP') || request.headers.get('x-forwarded-for') || '';
      if (shareLocationLimited(ip, pet.id, now)) {
        return json({ error: 'Esperá un momento antes de volver a compartir la ubicación.' }, 429);
      }

      const owners = await d1(env, 'SELECT id, name, verified_phone FROM users WHERE id = ?', [pet.user_id]);
      const owner = owners[0];

      // Actor SOLO desde sesión opcional. Ignorar cualquier nombre enviado por el cliente.
      const actorUserId = await authUser(request, env, body);
      let actorName = null;
      if (actorUserId) {
        const actors = await d1(env, 'SELECT name, username FROM users WHERE id = ?', [actorUserId]);
        actorName = displayPersonName(actors[0] || null);
      }

      const id = `loc-${now}-${Math.random().toString(36).slice(2, 8)}`;
      let status = 'no_phone';
      let smsResult = null;

      if (owner && owner.verified_phone) {
        const mapsUrl = `https://maps.google.com/?q=${lat},${lon}`;
        const precision = accuracy ? ` (precisión ±${Math.round(accuracy)}m)` : '';
        const msg = `🐾 Animaldex: alguien compartió su ubicación en el perfil de ${pet.name}${precision}.\n📍 ${mapsUrl}`;
        smsResult = await sendTwilioSms(env, owner.verified_phone, msg);
        status = smsResult.ok ? 'sent' : smsResult.provider === 'demo' ? 'demo' : 'failed';
      }

      await ensureLocationActorColumn(env);
      await d1(
        env,
        'INSERT INTO location_shares (id, pet_id, owner_id, lat, lon, accuracy, sms_status, created_at, actor_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [id, pet.id, pet.user_id, lat, lon, accuracy, status, now, actorUserId]
      );

      try {
        await notifyUserPush(env, {
          userId: pet.user_id,
          type: 'location',
          idempotencyKey: locationPushIdempotencyKey(id),
          nowMs: now,
          buildMessage: (token) =>
            locationPushMessage({
              token,
              petName: pet.name,
              petId: pet.id,
              shareId: id,
              actorName,
            }),
        });
      } catch (_) {}

      return json({ ok: true, status, notified: status === 'sent' });
    }

    // ---------- Escrituras (requieren sesión) ----------

    const userId = await authUser(request, env, body);
    if (!userId) return json({ error: 'Inicia sesión para continuar' }, 401);

    const authReel = await handleAuthReelAction(env, body, json, clean, userId, notifyUserPush);
    if (authReel) return authReel;

    const authStory = await handleAuthStoryAction(env, body, json, clean, userId, notifyUserPush);
    if (authStory) return authStory;

    const authAdoption = await handleAuthAdoptionAction(env, request, body, action, now, userId, adoptionDeps());
    if (authAdoption) return authAdoption;

    if (action === 'registerPushToken') {
      const expoPushToken = clean(body.expoPushToken, 200);
      const platform = clean(body.platform, 20) || 'android';
      const deviceId = clean(body.deviceId, 80) || null;
      if (!isExpoPushToken(expoPushToken)) return json({ error: 'Token de push inválido' }, 400);
      const existing = await d1(env, 'SELECT * FROM user_push_tokens WHERE expo_push_token = ?', [expoPushToken]);
      const planned = assignPushToken(mapPushTokenRow(existing[0]) || null, {
        userId,
        expoPushToken,
        platform,
        deviceId,
        now,
        newId: `ptok-${now}-${Math.random().toString(36).slice(2, 8)}`,
      });
      if (planned.action === 'insert') {
        await d1(
          env,
          `INSERT INTO user_push_tokens
            (id, user_id, expo_push_token, platform, device_id, enabled, created_at, updated_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
          [
            planned.row.id,
            planned.row.userId,
            planned.row.expoPushToken,
            planned.row.platform,
            planned.row.deviceId,
            planned.row.createdAt,
            planned.row.updatedAt,
            planned.row.lastSeenAt,
          ]
        );
      } else {
        await d1(
          env,
          `UPDATE user_push_tokens
              SET user_id = ?, platform = ?, device_id = ?, enabled = 1, updated_at = ?, last_seen_at = ?
            WHERE expo_push_token = ?`,
          [planned.row.userId, planned.row.platform, planned.row.deviceId, planned.row.updatedAt, planned.row.lastSeenAt, expoPushToken]
        );
      }
      return json({ ok: true, action: planned.action });
    }

    if (action === 'unregisterPushToken') {
      const expoPushToken = clean(body.expoPushToken, 200);
      if (!isExpoPushToken(expoPushToken)) return json({ ok: true });
      await d1(
        env,
        'UPDATE user_push_tokens SET enabled = 0, updated_at = ? WHERE expo_push_token = ? AND user_id = ?',
        [now, expoPushToken, userId]
      );
      return json({ ok: true });
    }

    // Vincula una chapita QR (todavía sin asignar) a una mascota del usuario
    // autenticado. Se usa justo después de crear la mascota en el flujo de
    // "escaneé una chapita → me registro → registro a mi mascota".
    if (action === 'claimTag') {
      const code = parseIncomingTagCode(body.code);
      const petId = clean(body.petId, 80);
      if (!code) return json({ error: 'Código inválido' }, 400);
      const tags = await d1(env, 'SELECT * FROM pet_tags WHERE CAST(code AS TEXT) = ? OR public_code = ?', [code, code]);
      if (!tags[0]) return json({ error: 'Chapita no encontrada' }, 404);
      if (tags[0].status === 'claimed') return json({ error: 'Esta chapita ya fue asignada a una mascota' }, 409);
      const pets = await d1(env, 'SELECT id FROM pets WHERE id = ? AND user_id = ?', [petId, userId]);
      if (!pets[0]) return json({ error: 'Esa mascota no es tuya' }, 403);
      await d1(
        env,
        "UPDATE pet_tags SET status = 'claimed', pet_id = ?, claimed_by_user_id = ?, claimed_at = ? WHERE code = ?",
        [petId, userId, now, tags[0].code]
      );
      return json({ ok: true });
    }

    // Panel de administrador: solo ADMIN_USERNAMES puede generar y listar chapitas.
    if (action === 'createTag' || action === 'listTags') {
      const admins = await d1(env, 'SELECT username FROM users WHERE id = ?', [userId]);
      const username = admins[0]?.username || '';
      if (!ADMIN_USERNAMES.includes(username)) return json({ error: 'No autorizado' }, 403);

      if (action === 'createTag') {
        const publicCode = parseManualTagCode(body.code);
        if (!String(body.code ?? '').trim()) return json({ error: TAG_CODE_REQUIRED }, 400);
        if (!publicCode) return json({ error: TAG_CODE_INVALID }, 400);
        const existing = await d1(
          env,
          'SELECT code FROM pet_tags WHERE public_code = ? OR CAST(code AS TEXT) = ? LIMIT 1',
          [publicCode, publicCode]
        );
        if (existing[0]) return json({ error: TAG_CODE_TAKEN }, 409);
        const maxRows = await d1(env, 'SELECT MAX(code) AS m FROM pet_tags');
        const nextCode = (maxRows[0].m || 0) + 1;
        try {
          await d1(env, 'INSERT INTO pet_tags (code, public_code, status, created_by, created_at) VALUES (?, ?, ?, ?, ?)', [
            nextCode, publicCode, 'unclaimed', userId, now,
          ]);
        } catch (e) {
          const msg = String(e && e.message || '');
          if (/UNIQUE|constraint/i.test(msg)) return json({ error: TAG_CODE_TAKEN }, 409);
          throw e;
        }
        return json({ ok: true, code: publicCode });
      }

      // listTags
      const rows = await d1(
        env,
        `SELECT t.*, p.name AS pet_name, p.emoji AS pet_emoji, p.avatar_url AS pet_avatar
         FROM pet_tags t LEFT JOIN pets p ON p.id = t.pet_id
         ORDER BY t.code DESC`
      );
      return json({
        ok: true,
        tags: rows.map((r) => ({
          code: r.public_code || String(r.code),
          status: r.status,
          petId: r.pet_id || null,
          petName: r.pet_name || null,
          petEmoji: r.pet_emoji || null,
          petAvatar: r.pet_avatar || null,
          createdAt: r.created_at,
          claimedAt: r.claimed_at || null,
        })),
      });
    }

    if (action === 'myState') {
      const [likes, saves, follows, pets] = await Promise.all([
        d1(env, 'SELECT post_id FROM likes WHERE user_id = ?', [userId]),
        d1(env, 'SELECT post_id FROM saves WHERE user_id = ?', [userId]),
        d1(env, 'SELECT target_type, target_id FROM follows WHERE user_id = ?', [userId]),
        d1(env, 'SELECT * FROM pets WHERE user_id = ? AND archived_at IS NULL ORDER BY created_at ASC', [userId]),
      ]);
      return json({
        ok: true,
        state: {
          likedPosts: likes.map((r) => r.post_id),
          savedPosts: saves.map((r) => r.post_id),
          followedPets: follows.filter((r) => r.target_type === 'pet').map((r) => r.target_id),
          followedUsers: follows.filter((r) => r.target_type === 'user').map((r) => r.target_id),
          myPets: pets.map(petRow),
        },
      });
    }

    if (action === 'like') {
      const postId = clean(body.postId, 80);
      if (body.value) await d1(env, 'INSERT OR IGNORE INTO likes (user_id, post_id, created_at) VALUES (?, ?, ?)', [userId, postId, now]);
      else await d1(env, 'DELETE FROM likes WHERE user_id = ? AND post_id = ?', [userId, postId]);
      const count = await d1(env, 'SELECT COUNT(*) AS n FROM likes WHERE post_id = ?', [postId]);
      if (body.value) {
        const posts = await d1(env, 'SELECT user_id FROM posts WHERE id = ?', [postId]);
        const ownerId = posts[0]?.user_id;
        if (ownerId) {
          const actorName = await actorDisplayName(env, userId);
          schedulePushCenterWork(ctx, ingestPushEvent(env, notifyUserPush, {
            kind: PUSH_KIND.LIKE,
            actorId: userId,
            actorName,
            recipientId: ownerId,
            targetId: postId,
            idempotencyKey: `push:like:${postId}:${userId}:${now}`,
            now,
          }));
        }
      }
      return json({ ok: true, likeCount: count[0].n });
    }

    if (action === 'save') {
      const postId = clean(body.postId, 80);
      if (body.value) await d1(env, 'INSERT OR IGNORE INTO saves (user_id, post_id, created_at) VALUES (?, ?, ?)', [userId, postId, now]);
      else await d1(env, 'DELETE FROM saves WHERE user_id = ? AND post_id = ?', [userId, postId]);
      return json({ ok: true });
    }

    if (action === 'savedPosts') {
      const rows = await d1(env, `${POST_SELECT} WHERE p.id IN (SELECT post_id FROM saves WHERE user_id = ?) ORDER BY p.created_at DESC LIMIT 60`, [userId]);
      return json({ ok: true, posts: rows.map(postRow) });
    }

    if (action === 'follow') {
      const targetType = body.targetType === 'user' ? 'user' : body.targetType === 'profile' ? 'profile' : 'pet';
      const targetId = clean(body.targetId, 80);
      if (body.value) await d1(env, 'INSERT OR IGNORE INTO follows (user_id, target_type, target_id, created_at) VALUES (?, ?, ?, ?)', [userId, targetType, targetId, now]);
      else await d1(env, 'DELETE FROM follows WHERE user_id = ? AND target_type = ? AND target_id = ?', [userId, targetType, targetId]);
      if (body.value) {
        const actorName = await actorDisplayName(env, userId);
        if (targetType === 'user') {
          schedulePushCenterWork(ctx, ingestPushEvent(env, notifyUserPush, {
            kind: PUSH_KIND.FOLLOW_USER,
            actorId: userId,
            actorName,
            recipientId: targetId,
            targetId,
            idempotencyKey: `push:follow_user:${targetId}:${userId}:${now}`,
            now,
          }));
        } else if (targetType === 'pet') {
          const pets = await d1(env, 'SELECT user_id, name FROM pets WHERE id = ?', [targetId]);
          if (pets[0]) {
            schedulePushCenterWork(ctx, ingestPushEvent(env, notifyUserPush, {
              kind: PUSH_KIND.FOLLOW_PET,
              actorId: userId,
              actorName,
              recipientId: pets[0].user_id,
              targetId,
              petName: pets[0].name,
              petId: targetId,
              subjectName: pets[0].name,
              idempotencyKey: `push:follow_pet:${targetId}:${userId}:${now}`,
              now,
            }));
          }
        } else if (targetType === 'profile') {
          const pages = await d1(env, 'SELECT account_id, name FROM profiles WHERE id = ?', [targetId]);
          if (pages[0]) {
            schedulePushCenterWork(ctx, ingestPushEvent(env, notifyUserPush, {
              kind: PUSH_KIND.FOLLOW_PAGE,
              actorId: userId,
              actorName,
              recipientId: pages[0].account_id,
              targetId,
              pageName: pages[0].name,
              profileId: targetId,
              idempotencyKey: `push:follow_page:${targetId}:${userId}:${now}`,
              now,
            }));
          }
        }
      }
      return json({ ok: true });
    }

    if (action === 'comment') {
      const postId = clean(body.postId, 80);
      const text = clean(body.text, 500);
      if (!text) return json({ error: 'Comentario vacío' }, 400);
      const id = `c-${now}-${Math.random().toString(36).slice(2, 8)}`;
      await d1(env, 'INSERT INTO comments (id, post_id, user_id, text, created_at) VALUES (?, ?, ?, ?, ?)', [id, postId, userId, text, now]);
      const posts = await d1(env, 'SELECT user_id FROM posts WHERE id = ?', [postId]);
      if (posts[0]) {
        const actorName = await actorDisplayName(env, userId);
        schedulePushCenterWork(ctx, ingestPushEvent(env, notifyUserPush, {
          kind: PUSH_KIND.POST_COMMENT,
          actorId: userId,
          actorName,
          recipientId: posts[0].user_id,
          targetId: postId,
          preview: text,
          idempotencyKey: `push:post_comment:${id}`,
          now,
        }));
      }
      return json({ ok: true, id, createdAt: now });
    }

    // ---------- Alertas: escrituras (requieren sesión) ----------

    if (action === 'createAlert') {
      const type = parseAlertType(body.type) || 'lost';
      const petName = clean(body.petName, 40);
      const species = clean(body.species, 20) || 'perro';
      const breed = clean(body.breed, 60);
      const description = clean(body.description, 600);
      const image = clean(body.image, 2000);
      const locality = clean(body.locality, 100);
      const province = clean(body.province, 100);
      const country = clean(body.country, 10) || 'AR';
      const lat = body.lat != null && Number.isFinite(Number(body.lat)) ? Number(body.lat) : null;
      const lon = body.lon != null && Number.isFinite(Number(body.lon)) ? Number(body.lon) : null;
      const eventDate = body.eventDate != null && Number.isFinite(Number(body.eventDate)) ? Number(body.eventDate) : now;
      const sexParsed = parsePetSex(body.sex);
      const sex = sexParsed.ok ? sexParsed.value : null;

      if (!image) return json({ error: 'Falta la foto del animal' }, 400);
      if (image.startsWith('data:')) return json({ error: 'La imagen debe subirse primero a Cloudflare' }, 400);
      if (!description) return json({ error: 'Agrega una descripción' }, 400);
      if (!locality) return json({ error: 'Falta la localidad del hecho' }, 400);

      let authorProfileId = null;
      let contactWhatsapp = null;
      let contactPhone = null;
      if (type === 'adoption') {
        const profileId = clean(body.authorProfileId, 80);
        if (profileId) {
          const prs = await d1(env, 'SELECT * FROM profiles WHERE id = ? AND account_id = ? LIMIT 1', [profileId, userId]);
          if (!prs[0]) return json({ error: 'Página no encontrada' }, 400);
          authorProfileId = prs[0].id;
          if (prs[0].type === 'protector') {
            const parsed = parseProtectorAdoptionContact('protector', prs[0].adoption_whatsapp, prs[0].adoption_phone);
            if (!parsed.ok) return json({ error: parsed.error || ADOPTION_CONTACT_REQUIRED }, 400);
          } else {
            const parsed = parseProtectorAdoptionContact('protector', body.contactWhatsapp, body.contactPhone);
            if (!parsed.ok) return json({ error: parsed.error || ADOPTION_CONTACT_REQUIRED }, 400);
            contactWhatsapp = parsed.whatsapp;
            contactPhone = parsed.phone;
          }
        } else {
          const parsed = parseProtectorAdoptionContact('protector', body.contactWhatsapp, body.contactPhone);
          if (!parsed.ok) return json({ error: parsed.error || ADOPTION_CONTACT_REQUIRED }, 400);
          contactWhatsapp = parsed.whatsapp;
          contactPhone = parsed.phone;
        }
      }

      // Identidad territorial normalizada. Se valida contra el catálogo del
      // servidor: un placeId inventado se rechaza en vez de guardarse.
      if (placeIdRejected(body)) return json({ error: 'Esa ubicación no está en el catálogo' }, 400);
      const place = normalizeIncomingPlace(body);
      const geo = await geoInsertFragment(env, 'alerts', place);
      const locRef = await locationReferenceInsertFragment(env, body.locationReference);
      const breedFrag = await breedIdInsertFragment(env, body.breedId != null ? body.breedId : null, species);
      const breedId = breedFrag.breedId;

      const id = `alert-${now}-${Math.random().toString(36).slice(2, 8)}`;
      await d1(
        env,
        `INSERT INTO alerts (id, user_id, type, status, pet_name, species, breed, description, image, locality, province, country, lat, lon, event_date, created_at, renewed_at, sex, author_profile_id, contact_whatsapp, contact_phone${geo.columns}${locRef.columns}${breedFrag.columns})
         VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${geo.placeholders}${locRef.placeholders}${breedFrag.placeholders})`,
        [id, userId, type, petName || null, species, breedFrag.breedId ? (breed || breedDisplayFromId(breedFrag.breedId)) : breed, description, image, locality, province || null, country, lat, lon, eventDate, now, now, sex, authorProfileId, contactWhatsapp, contactPhone, ...geo.values, ...locRef.values, ...breedFrag.values]
      );
      const rows = await d1(env, `${ALERT_SELECT} WHERE a.id = ?`, [id]);
      const [alert] = await attachLikedFlags(env, rows, userId);
      if (type === 'found' && breedId) {
        const actors = await d1(env, 'SELECT username, name FROM users WHERE id = ?', [userId]);
        schedulePushCenterWork(ctx, recordLostBreedMatches(env, notifyUserPush, {
          found: {
            id,
            userId,
            type: 'found',
            species,
            breedId,
            locality,
            placeId: place && place.placeId,
          },
          actor: { id: userId, username: actors[0]?.username, name: actors[0]?.name },
          now,
        }));
      }
      return json({ ok: true, alert });
    }

    if (action === 'myAlerts') {
      const tab = clean(body.tab, 20) === 'resolved' ? 'resolved' : 'active';
      const before = Number(body.before) || now + 1000;
      const limit = Math.min(Number(body.limit) || 20, 40);
      const conditions = tab === 'resolved'
        ? "(a.status = 'resolved' OR a.resolved_at IS NOT NULL)"
        : "(a.status IS NULL OR a.status = 'active') AND a.resolved_at IS NULL";
      const rows = await d1(
        env,
        `${ALERT_SELECT} WHERE a.user_id = ? AND ${conditions}
           AND COALESCE(a.renewed_at, a.created_at, a.resolved_at) < ?
         ORDER BY COALESCE(a.resolved_at, a.renewed_at, a.created_at) DESC
         LIMIT ?`,
        [userId, before, limit + 1]
      );
      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      const alerts = await attachLikedFlags(env, page, userId);
      return json({ ok: true, alerts, hasMore });
    }

    if (action === 'resolveAlert') {
      const alertId = clean(body.alertId, 80);
      if (!alertId) return json({ error: 'Falta la alerta' }, 400);
      const owned = await d1(env, 'SELECT * FROM alerts WHERE id = ?', [alertId]);
      if (!owned[0]) return json({ error: 'Alerta no encontrada' }, 404);
      if (owned[0].user_id !== userId) return json({ error: ALERT_RESOLVE_OWNER_ERROR }, 403);
      if (owned[0].resolved_at || owned[0].status === 'resolved') {
        return json({ error: ALERT_ALREADY_RESOLVED }, 400);
      }
      const allowed = allowedResolutionForType(owned[0].type);
      if (!allowed) return json({ error: ALERT_RESOLVE_TYPE_ERROR }, 400);
      const requested = parseAlertResolutionType(body.resolutionType);
      if (requested && requested !== allowed) return json({ error: ALERT_RESOLVE_TYPE_ERROR }, 400);
      await d1(
        env,
        "UPDATE alerts SET status = 'resolved', resolved_at = ?, resolution_type = ? WHERE id = ?",
        [now, allowed, alertId]
      );
      const rows = await d1(env, `${ALERT_SELECT} WHERE a.id = ?`, [alertId]);
      const [alert] = await attachLikedFlags(env, rows, userId);
      return json({ ok: true, alert });
    }

    if (action === 'renewAlert') {
      const alertId = clean(body.alertId, 80);
      if (!alertId) return json({ error: 'Falta la alerta' }, 400);
      const owned = await d1(env, 'SELECT * FROM alerts WHERE id = ?', [alertId]);
      if (!owned[0]) return json({ error: 'Alerta no encontrada' }, 404);
      if (owned[0].user_id !== userId) return json({ error: 'Esa alerta no es tuya' }, 403);
      if (owned[0].resolved_at || owned[0].status === 'resolved') {
        return json({ error: ALERT_RESOLVED_NOT_RENEWABLE }, 400);
      }
      const last = owned[0].renewed_at || owned[0].created_at;
      if (now - last < ALERT_RENEW_MS) {
        return json({ error: 'Todavía no pasaron 7 días desde la última renovación.' }, 400);
      }
      const lifecycle = await renewAlertLifecycleSql(env, owned[0], now);
      await d1(
        env,
        `UPDATE alerts SET renewed_at = ?, renewal_notified_at = NULL${lifecycle.sql} WHERE id = ?`,
        [now, ...lifecycle.values, alertId]
      );
      const rows = await d1(env, `${ALERT_SELECT} WHERE a.id = ?`, [alertId]);
      const [alert] = await attachLikedFlags(env, rows, userId);
      return json({ ok: true, alert });
    }

    if (action === 'deleteAlert') {
      const alertId = clean(body.alertId, 80);
      if (!alertId) return json({ error: 'Falta la alerta' }, 400);
      const owned = await d1(env, 'SELECT id FROM alerts WHERE id = ? AND user_id = ?', [alertId, userId]);
      if (!owned[0]) return json({ error: 'Esa alerta no es tuya' }, 403);
      await d1(env, 'DELETE FROM alert_likes WHERE alert_id = ?', [alertId]);
      await d1(env, 'DELETE FROM alert_comments WHERE alert_id = ?', [alertId]);
      await d1(env, 'DELETE FROM alerts WHERE id = ?', [alertId]);
      return json({ ok: true });
    }

    if (action === 'alertLike') {
      const alertId = clean(body.alertId, 80);
      if (body.value) await d1(env, 'INSERT OR IGNORE INTO alert_likes (user_id, alert_id, created_at) VALUES (?, ?, ?)', [userId, alertId, now]);
      else await d1(env, 'DELETE FROM alert_likes WHERE user_id = ? AND alert_id = ?', [userId, alertId]);
      const count = await d1(env, 'SELECT COUNT(*) AS n FROM alert_likes WHERE alert_id = ?', [alertId]);
      return json({ ok: true, likeCount: count[0].n });
    }

    if (action === 'alertComment') {
      const alertId = clean(body.alertId, 80);
      const text = clean(body.text, 500);
      if (!text) return json({ error: 'Comentario vacío' }, 400);
      const id = `ac-${now}-${Math.random().toString(36).slice(2, 8)}`;
      await d1(env, 'INSERT INTO alert_comments (id, alert_id, user_id, text, created_at) VALUES (?, ?, ?, ?, ?)', [id, alertId, userId, text, now]);
      const alerts = await d1(env, 'SELECT user_id, pet_name FROM alerts WHERE id = ?', [alertId]);
      if (alerts[0]) {
        const actorName = await actorDisplayName(env, userId);
        schedulePushCenterWork(ctx, ingestPushEvent(env, notifyUserPush, {
          kind: PUSH_KIND.ALERT_COMMENT,
          actorId: userId,
          actorName,
          recipientId: alerts[0].user_id,
          targetId: alertId,
          petName: alerts[0].pet_name,
          preview: text,
          idempotencyKey: `push:alert_comment:${id}`,
          now,
        }));
      }
      return json({ ok: true, id, createdAt: now });
    }

    // ---------- Mercado: escrituras (requieren sesión) ----------

    if (action === 'createListing') {
      const kind = body.kind === 'service' ? 'service' : 'product';
      const title = clean(body.title, 100);
      const category = clean(body.category, 40) || 'otros';
      const description = clean(body.description, 1000);
      const pricePatitas = Math.max(0, Math.round(Number(body.pricePatitas) || 0));
      const priceArs =
        body.priceArs != null && Number.isFinite(Number(body.priceArs)) ? Math.max(0, Math.round(Number(body.priceArs))) : null;
      const stock =
        body.stock != null && Number.isFinite(Number(body.stock)) ? Math.max(0, Math.round(Number(body.stock))) : null;
      const deliveryMethod = clean(body.deliveryMethod, 20) || null;
      const modality = clean(body.modality, 20) || null;
      const availability = clean(body.availability, 200) || null;
      const images = Array.isArray(body.images) ? body.images.slice(0, 6).map((x) => clean(x, 2000)).filter(Boolean) : [];
      const locality = clean(body.locality, 100);
      const province = clean(body.province, 100);
      const lat = body.lat != null && Number.isFinite(Number(body.lat)) ? Number(body.lat) : null;
      const lon = body.lon != null && Number.isFinite(Number(body.lon)) ? Number(body.lon) : null;

      if (!title) return json({ error: 'Ponle un nombre a tu publicación' }, 400);
      if (images.length === 0) return json({ error: 'Agrega al menos una foto' }, 400);
      if (images.some((i) => i.startsWith('data:'))) return json({ error: 'Las imágenes deben subirse primero a Cloudflare' }, 400);
      if (!description) return json({ error: 'Agrega una descripción' }, 400);
      if (!locality) return json({ error: 'Falta la ubicación' }, 400);
      const contactMethod = body.contactMethod === 'phone' ? 'phone' : body.contactMethod === 'whatsapp' ? 'whatsapp' : '';
      const contactValue = normalizePhone(body.contactValue || '');
      if (!contactMethod || !contactValue) return json({ error: 'Elegí WhatsApp o teléfono e ingresá un número válido.' }, 400);

      if (placeIdRejected(body)) return json({ error: 'Esa ubicación no está en el catálogo' }, 400);
      const place = normalizeIncomingPlace(body);
      const geo = await geoInsertFragment(env, 'listings', place);

      const id = `listing-${now}-${Math.random().toString(36).slice(2, 8)}`;
      await d1(
        env,
        `INSERT INTO listings (id, user_id, kind, title, category, description, price_patitas, price_ars, stock, delivery_method, modality, availability, images, locality, province, country, lat, lon, status, created_at, contact_method, contact_value${geo.columns})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?${geo.placeholders})`,
        [id, userId, kind, title, category, description, pricePatitas, priceArs, stock, deliveryMethod, modality, availability, JSON.stringify(images), locality, province || null, 'AR', lat, lon, now, contactMethod, contactValue, ...geo.values]
      );
      const rows = await d1(env, `${LISTING_SELECT} WHERE l.id = ?`, [id]);
      const [listing] = await attachFavoritedFlags(env, rows, userId);
      return json({ ok: true, listing });
    }

    if (action === 'deleteListing') {
      const listingId = clean(body.listingId, 80);
      const rows = await d1(env, 'SELECT id FROM listings WHERE id = ? AND user_id = ?', [listingId, userId]);
      if (!rows[0]) return json({ error: 'Esa publicación no es tuya' }, 403);
      await d1(env, "UPDATE listings SET status = 'removed', updated_at = ? WHERE id = ?", [now, listingId]);
      return json({ ok: true });
    }

    if (action === 'myListings') {
      const rows = await d1(
        env,
        `${LISTING_SELECT} WHERE l.user_id = ? AND l.status IN ('active', 'sold') ORDER BY COALESCE(l.renewed_at, l.created_at) DESC LIMIT 80`,
        [userId]
      );
      const listings = await attachFavoritedFlags(env, rows, userId);
      return json({ ok: true, listings });
    }

    if (action === 'renewListing') {
      const listingId = clean(body.listingId, 80);
      const owned = await d1(env, 'SELECT id, user_id, status, created_at, renewed_at FROM listings WHERE id = ?', [listingId]);
      if (!owned[0]) return json({ error: 'Publicación no encontrada' }, 404);
      if (owned[0].user_id !== userId) return json({ error: LISTING_RENEW_OWNER_ERROR }, 403);
      const reason = listingRenewRejectReason(
        { status: owned[0].status, createdAt: owned[0].created_at, renewedAt: owned[0].renewed_at },
        now
      );
      if (reason) return json({ error: reason }, 400);
      await d1(env, 'UPDATE listings SET renewed_at = ?, updated_at = ? WHERE id = ?', [now, now, listingId]);
      const rows = await d1(env, `${LISTING_SELECT} WHERE l.id = ?`, [listingId]);
      const [listing] = await attachFavoritedFlags(env, rows, userId);
      return json({ ok: true, listing });
    }

    if (action === 'markListingSold') {
      const listingId = clean(body.listingId, 80);
      const owned = await d1(env, 'SELECT id FROM listings WHERE id = ? AND user_id = ?', [listingId, userId]);
      if (!owned[0]) return json({ error: 'Esa publicación no es tuya' }, 403);
      await d1(env, "UPDATE listings SET status = 'sold', updated_at = ? WHERE id = ?", [now, listingId]);
      const rows = await d1(env, `${LISTING_SELECT} WHERE l.id = ?`, [listingId]);
      const [listing] = await attachFavoritedFlags(env, rows, userId);
      return json({ ok: true, listing });
    }

    if (action === 'listingFavorite') {
      const listingId = clean(body.listingId, 80);
      if (body.value) await d1(env, 'INSERT OR IGNORE INTO listing_favorites (user_id, listing_id, created_at) VALUES (?, ?, ?)', [userId, listingId, now]);
      else await d1(env, 'DELETE FROM listing_favorites WHERE user_id = ? AND listing_id = ?', [userId, listingId]);
      const count = await d1(env, 'SELECT COUNT(*) AS n FROM listing_favorites WHERE listing_id = ?', [listingId]);
      return json({ ok: true, favoriteCount: count[0].n });
    }

    if (action === 'myFavoriteListings') {
      const rows = await d1(
        env,
        `${LISTING_SELECT} WHERE l.id IN (SELECT listing_id FROM listing_favorites WHERE user_id = ?) AND l.status = 'active' ORDER BY l.created_at DESC LIMIT 60`,
        [userId]
      );
      const listings = await attachFavoritedFlags(env, rows, userId);
      return json({ ok: true, listings });
    }

    if (action === 'listingComment') {
      const listingId = clean(body.listingId, 80);
      const text = clean(body.text, 500);
      if (!text) return json({ error: 'Escribe tu consulta' }, 400);
      const id = `lc-${now}-${Math.random().toString(36).slice(2, 8)}`;
      await d1(env, 'INSERT INTO listing_comments (id, listing_id, user_id, text, created_at) VALUES (?, ?, ?, ?, ?)', [id, listingId, userId, text, now]);
      const listings = await d1(env, 'SELECT user_id, title FROM listings WHERE id = ?', [listingId]);
      if (listings[0]) {
        const actorName = await actorDisplayName(env, userId);
        schedulePushCenterWork(ctx, ingestPushEvent(env, notifyUserPush, {
          kind: PUSH_KIND.LISTING_COMMENT,
          actorId: userId,
          actorName,
          recipientId: listings[0].user_id,
          targetId: listingId,
          listingTitle: listings[0].title,
          idempotencyKey: `push:listing_comment:${id}`,
          now,
        }));
      }
      return json({ ok: true, id, createdAt: now });
    }

    if (action === 'sellerReview') {
      const targetUserId = clean(body.targetUserId, 80);
      const rating = Math.min(5, Math.max(1, Math.round(Number(body.rating) || 0)));
      const text = clean(body.text, 500);
      if (!targetUserId) return json({ error: 'Falta el vendedor' }, 400);
      if (!Number.isFinite(Number(body.rating)) || rating < 1) return json({ error: 'Selecciona una calificación' }, 400);
      if (targetUserId === userId) return json({ error: 'No puedes calificarte a ti mismo' }, 400);
      const id = `sr-${now}-${Math.random().toString(36).slice(2, 8)}`;
      await d1(
        env,
        `INSERT INTO seller_reviews (id, seller_user_id, reviewer_user_id, rating, text, created_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(seller_user_id, reviewer_user_id) DO UPDATE SET rating = excluded.rating, text = excluded.text, created_at = excluded.created_at`,
        [id, targetUserId, userId, rating, text || null, now]
      );
      return json({ ok: true });
    }

    if (action === 'createPost') {
      const petId = clean(body.petId, 80);
      const image = clean(body.image, 2000);
      const imageWidth = Number.isInteger(body.imageWidth) && body.imageWidth > 0 ? body.imageWidth : null;
      const imageHeight = Number.isInteger(body.imageHeight) && body.imageHeight > 0 ? body.imageHeight : null;
      const caption = clean(body.caption, POST_CAPTION_MAX);
      let backgroundId = image ? null : clean(body.backgroundId, 80) || null;
      if (!image && !caption) return json({ error: 'Escribe algo o agrega una foto' }, 400);
      if (image && image.startsWith('data:')) return json({ error: 'La imagen debe subirse primero a Cloudflare' }, 400);
      if (!image) {
        if (!backgroundId || !ALLOWED_POST_BACKGROUNDS.has(backgroundId)) {
          return json({ error: 'Elegí un fondo para la publicación de texto' }, 400);
        }
      } else {
        backgroundId = null;
      }
      let ownedPet = null;
      if (petId) {
        const pets = await d1(env, 'SELECT id, user_id, profile_id FROM pets WHERE id = ? AND user_id = ?', [petId, userId]);
        if (!pets[0]) return json({ error: POST_PET_NOT_OWNED_ERROR }, 403);
        ownedPet = pets[0];
      }
      let authorProfileId = clean(body.authorProfileId, 80) || null;
      let authorRow = null;
      if (authorProfileId) {
        const owned = await d1(env, 'SELECT id, type, account_id FROM profiles WHERE id = ? AND account_id = ?', [authorProfileId, userId]);
        if (!owned[0]) return json({ error: 'Ese perfil no es tuyo' }, 403);
        authorRow = owned[0];
      } else {
        const personal = await ensurePersonalProfile(env, userId);
        authorProfileId = personal ? personal.id : null;
        authorRow = personal || null;
      }
      if (ownedPet) {
        let petProfile = null;
        if (ownedPet.profile_id) {
          const prs = await d1(env, 'SELECT id, type, account_id FROM profiles WHERE id = ?', [ownedPet.profile_id]);
          petProfile = prs[0] || null;
        }
        const gate = petAllowedForAuthorIdentity({
          accountId: userId,
          pet: { userId: ownedPet.user_id, profileId: ownedPet.profile_id },
          author: authorRow
            ? { id: authorRow.id, type: authorRow.type, accountId: authorRow.account_id }
            : null,
          petProfile: petProfile
            ? { id: petProfile.id, type: petProfile.type, accountId: petProfile.account_id }
            : null,
        });
        if (!gate.ok) {
          if (gate.code === 'pet_not_owned') return json({ error: POST_PET_NOT_OWNED_ERROR }, 403);
          return json({ error: POST_PET_IDENTITY_ERROR }, 403);
        }
      }
      const id = `post-${now}-${Math.random().toString(36).slice(2, 8)}`;
      await d1(env, 'INSERT INTO posts (id, user_id, pet_id, image, caption, created_at, author_profile_id, image_w, image_h, background_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [id, userId, petId, image, caption, now, authorProfileId, imageWidth, imageHeight, backgroundId]);
      const rows = await d1(env, `${POST_SELECT} WHERE p.id = ?`, [id]);
      if (petId) {
        const pets = await d1(env, 'SELECT name FROM pets WHERE id = ?', [petId]);
        const petName = pets[0]?.name || 'una mascota';
        const followers = await d1(
          env,
          "SELECT user_id FROM follows WHERE target_type = 'pet' AND target_id = ? AND user_id != ?",
          [petId, userId]
        );
        for (const fol of followers) {
          schedulePushCenterWork(ctx, ingestPushEvent(env, notifyUserPush, {
            kind: PUSH_KIND.PET_FOLLOWING,
            actorId: userId,
            actorName: petName,
            recipientId: fol.user_id,
            targetId: petId,
            petId,
            petName,
            subjectName: petName,
            idempotencyKey: `push:pet_following:${fol.user_id}:${id}`,
            now,
          }));
        }
      }
      if (authorRow && (authorRow.type === 'business' || authorRow.type === 'protector')) {
        const pages = await d1(env, 'SELECT name FROM profiles WHERE id = ?', [authorProfileId]);
        const pageName = pages[0]?.name || 'Una página';
        const followers = await d1(
          env,
          "SELECT user_id FROM follows WHERE target_type = 'profile' AND target_id = ? AND user_id != ?",
          [authorProfileId, userId]
        );
        for (const fol of followers) {
          schedulePushCenterWork(ctx, ingestPushEvent(env, notifyUserPush, {
            kind: PUSH_KIND.PAGE_FOLLOWING,
            actorId: userId,
            actorName: pageName,
            recipientId: fol.user_id,
            targetId: authorProfileId,
            pageName,
            profileId: authorProfileId,
            subjectName: pageName,
            idempotencyKey: `push:page_following:${fol.user_id}:${id}`,
            now,
          }));
        }
      }
      return json({ ok: true, post: postRow(rows[0]) });
    }

    if (action === 'listProfiles') {
      await ensurePersonalProfile(env, userId);
      const rows = await d1(env, 'SELECT * FROM profiles WHERE account_id = ? ORDER BY created_at ASC', [userId]);
      return json({ ok: true, profiles: rows.map((r) => profileRow(r, { includeAdoptionContact: true })) });
    }

    if (action === 'createProfile') {
      const type = clean(body.type, 20);
      const name = clean(body.name, 60);
      const username = clean(body.username, 20).toLowerCase();
      const bioRes = acceptedBio(body.bio);
      if (!bioRes.ok) return json({ error: bioRes.error }, 400);
      const bio = bioRes.bio;
      const avatar = clean(body.avatar, 500) || null;
      if (type !== 'business' && type !== 'protector') {
        return json({ error: 'Solo se pueden crear perfiles de tienda o proteccionista' }, 400);
      }
      if (name.length < 2) return json({ error: 'Escribe el nombre del perfil' }, 400);
      if (humanPetSuffixBlocked(username)) {
        return json({ error: PET_SUFFIX_RESERVED_ERROR }, 400);
      }
      if (!USERNAME_RE.test(username)) {
        return json({ error: 'El usuario debe tener 3-20 caracteres: letras, números, punto o guion bajo' }, 400);
      }
      if (isReservedPublicUsername(username) || usernameLooksLikePhone(username)) {
        return json({ error: 'Ese nombre de usuario no está disponible' }, 400);
      }
      await ensurePersonalProfile(env, userId);
      const counts = await d1(env, 'SELECT type, COUNT(*) AS n FROM profiles WHERE account_id = ? GROUP BY type', [userId]);
      const nOf = (t) => (counts.find((r) => r.type === t)?.n || 0);
      if (type === 'business' && nOf('business') >= 2) {
        return json({ error: 'Ya alcanzaste el límite de 2 perfiles empresariales.' }, 400);
      }
      if (type === 'protector' && nOf('protector') >= 2) {
        return json({ error: 'Ya alcanzaste el límite de 2 perfiles de proteccionista.' }, 400);
      }
      if (nOf('personal') + nOf('business') + nOf('protector') >= 5) {
        return json({ error: 'Ya alcanzaste el límite de 5 perfiles.' }, 400);
      }
      if (await usernameTaken(env, username, null)) {
        return json({ error: 'Ese nombre de usuario ya está en uso' }, 409);
      }
      const contact = parseProtectorAdoptionContact(type, body.adoptionWhatsapp, body.adoptionPhone);
      if (!contact.ok) return json({ error: contact.error || ADOPTION_CONTACT_REQUIRED }, 400);
      const id = `prf-${now}-${Math.random().toString(36).slice(2, 8)}`;
      await d1(
        env,
        'INSERT INTO profiles (id, account_id, type, name, username, avatar_url, bio, created_at, adoption_whatsapp, adoption_phone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [id, userId, type, name, username, avatar, bio, now, contact.whatsapp, contact.phone]
      );
      const rows = await d1(env, 'SELECT * FROM profiles WHERE id = ?', [id]);
      return json({ ok: true, profile: profileRow(rows[0], { includeAdoptionContact: true }) });
    }

    if (action === 'updatePublicProfile') {
      const profileId = clean(body.profileId, 80);
      if (!profileId) return json({ error: 'Falta el perfil' }, 400);
      const owned = await d1(env, 'SELECT * FROM profiles WHERE id = ? AND account_id = ?', [profileId, userId]);
      if (!owned[0]) return json({ error: 'Ese perfil no es tuyo' }, 403);
      if (owned[0].type === 'personal') return json({ error: 'El perfil personal se edita desde tu cuenta' }, 400);
      const name = clean(body.name, 60);
      const username = clean(String(body.username || '').replace(/^@/, ''), 20).toLowerCase();
      const bioRes = acceptedBio(body.bio);
      if (!bioRes.ok) return json({ error: bioRes.error }, 400);
      const bio = bioRes.bio;
      const location = clean(body.location, 80);
      let locality = owned[0].locality || null;
      if (body.locality !== undefined) {
        locality = clean(body.locality, 100) || null;
      }
      const phone = clean(body.phone, 30);
      const avatar = clean(body.avatar, 500) || null;
      if (name.length < 2) return json({ error: 'Escribe el nombre del perfil' }, 400);
      if (humanPetSuffixBlocked(username)) {
        return json({ error: PET_SUFFIX_RESERVED_ERROR }, 400);
      }
      if (!USERNAME_RE.test(username)) {
        return json({ error: 'El usuario debe tener 3-20 caracteres: letras, números, punto o guion bajo' }, 400);
      }
      if (isReservedPublicUsername(username)) {
        return json({ error: 'Ese nombre de usuario no está disponible' }, 400);
      }
      if (await usernameTaken(env, username, userId, profileId)) {
        return json({ error: 'Ese nombre de usuario ya está en uso' }, 409);
      }
      const contact = parseProtectorAdoptionContact(
        owned[0].type,
        body.adoptionWhatsapp !== undefined ? body.adoptionWhatsapp : owned[0].adoption_whatsapp,
        body.adoptionPhone !== undefined ? body.adoptionPhone : owned[0].adoption_phone
      );
      if (!contact.ok) return json({ error: contact.error }, 400);
      if (placeIdRejected(body)) return json({ error: 'Esa ubicación no está en el catálogo' }, 400);
      const place = normalizeIncomingPlace(body);
      const geo = await geoUpdateFragment(env, 'profiles', place);
      await d1(
        env,
        `UPDATE profiles SET name = ?, username = ?, bio = ?, location = ?, locality = ?, phone = ?, avatar_url = COALESCE(?, avatar_url), adoption_whatsapp = ?, adoption_phone = ?${geo.sql} WHERE id = ?`,
        [name, username, bio, location, locality, phone, avatar, contact.whatsapp, contact.phone, ...geo.values, profileId]
      );
      if (body.petContactVisible !== undefined) {
        await updateProfilePetContactVisible(env, profileId, !!body.petContactVisible);
      }
      const rows = await d1(env, 'SELECT * FROM profiles WHERE id = ?', [profileId]);
      return json({ ok: true, profile: profileRow(rows[0], { includeAdoptionContact: true }) });
    }

    if (action === 'updatePost') {
      const postId = clean(body.postId, 80);
      const caption = clean(body.caption, POST_CAPTION_MAX);
      const rows = await d1(env, 'SELECT id FROM posts WHERE id = ? AND user_id = ?', [postId, userId]);
      if (!rows[0]) return json({ error: 'Esa publicación no es tuya' }, 403);
      await d1(env, 'UPDATE posts SET caption = ? WHERE id = ?', [caption, postId]);
      return json({ ok: true, caption });
    }

    if (action === 'deletePost') {
      const postId = clean(body.postId, 80);
      const rows = await d1(env, 'SELECT id, image FROM posts WHERE id = ? AND user_id = ?', [postId, userId]);
      if (!rows[0]) return json({ error: 'Esa publicación no es tuya' }, 403);
      const image = rows[0].image || '';

      await d1(env, 'DELETE FROM likes WHERE post_id = ?', [postId]);
      await d1(env, 'DELETE FROM saves WHERE post_id = ?', [postId]);
      await d1(env, 'DELETE FROM comments WHERE post_id = ?', [postId]);
      await d1(env, 'DELETE FROM posts WHERE id = ?', [postId]);

      let imageDeleted = false;
      const m = image.match(/imagedelivery\.net\/[^/]+\/([^/]+)\//);
      if (m && env.CF_ACCOUNT_ID && env.CF_IMAGES_TOKEN) {
        const stillUsed = await d1(env, 'SELECT COUNT(*) AS n FROM posts WHERE image = ?', [image]);
        if (stillUsed[0].n === 0) {
          try {
            const resp = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/images/v1/${m[1]}`, {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${env.CF_IMAGES_TOKEN}` },
            });
            imageDeleted = resp.ok;
          } catch {}
          await d1(env, 'DELETE FROM images WHERE url = ?', [image]).catch(() => {});
        }
      }
      return json({ ok: true, imageDeleted });
    }

    if (action === 'createPet') {
      const name = clean(body.name, 40);
      const species = normalizeSpecies(body.species) || 'perro';
      const breed = clean(body.breed, 60);
      const bioRes = acceptedBio(body.bio);
      if (!bioRes.ok) return json({ error: bioRes.error }, 400);
      const bio = bioRes.bio;
      const emoji = clean(body.emoji, 8) || emojiForSpecies(species);
      const avatarUrl = clean(body.avatarUrl, 500) || null;
      const size = normalizeSize(body.size) || null;
      const sexParsed = parsePetSex(body.sex);
      if (body.sex !== undefined && !sexParsed.ok) return json({ error: 'Sexo inválido' }, 400);
      const sex = body.sex === undefined ? null : sexParsed.value;
      const neutered = normalizeNeutered(body.neutered);
      const birthDate = clean(body.birthDate, 10) || null;
      if (name.length < 1) return json({ error: 'Ponle nombre a tu mascota' }, 400);
      if (birthDate && !isValidBirthDate(birthDate, now)) {
        return json({ error: 'La fecha de nacimiento no es válida' }, 400);
      }
      let username = parsePetUsernameInput(clean(body.username, 24));
      if (!username || !isValidPetUsername(username)) {
        return json({ error: PET_USERNAME_INVALID_ERROR }, 400);
      }
      if (await usernameTaken(env, username, null, null, null)) {
        return json({ error: PET_TAKEN_ERROR }, 409);
      }
      const takenName = await d1(env, 'SELECT id FROM pets WHERE LOWER(name) = LOWER(?)', [name]);
      if (takenName.length) return json({ error: 'Ya existe una mascota con ese nombre. Elegí otro nombre o usuario.' }, 409);

      let profileId = clean(body.profileId, 80) || null;
      let isProtectorPet = false;
      if (profileId) {
        const owned = await d1(env, "SELECT id, type FROM profiles WHERE id = ? AND account_id = ?", [profileId, userId]);
        if (!owned[0] || owned[0].type !== 'protector') {
          return json({ error: 'Ese perfil proteccionista no es tuyo' }, 403);
        }
        isProtectorPet = true;
      }

      const allowed = isProtectorPet ? ['en_adopcion', 'en_recuperacion'] : ['en_casa', 'perdido'];
      let careStatus = clean(body.careStatus, 30);
      if (!allowed.includes(careStatus)) careStatus = isProtectorPet ? 'en_adopcion' : 'en_casa';
      const adoptionStartedAt = careStatus === 'en_adopcion' ? now : null;

      const id = `pet-${now}-${Math.random().toString(36).slice(2, 8)}`;
      try {
        await d1(
          env,
          `INSERT INTO pets (
            id, user_id, name, username, species, breed, age, bio, emoji, avatar_url, created_at,
            profile_id, care_status, adoption_started_at, birth_date, size, sex, neutered
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [id, userId, name, username, species, breed, '', bio, emoji, avatarUrl, now, profileId, careStatus, adoptionStartedAt, birthDate, size, sex, neutered]
        );
      } catch (err) {
        if (isUniqueConstraintError(err)) return json({ error: PET_TAKEN_ERROR }, 409);
        throw err;
      }
      const dups = await d1(env, 'SELECT id FROM pets WHERE LOWER(username) = ?', [username]);
      if (dups.length > 1) {
        await d1(env, 'DELETE FROM pets WHERE id = ?', [id]);
        return json({ error: PET_TAKEN_ERROR }, 409);
      }
      const rows = await d1(env, 'SELECT * FROM pets WHERE id = ?', [id]);
      return json({ ok: true, pet: petRow(rows[0]) });
    }

    if (action === 'updatePet') {
      const p = await findOwnedPet(env, body.petId, userId);
      if (!p) return json({ error: 'Esa mascota no es tuya' }, 403);
      const name = clean(body.name, 40) || p.name;
      const species = normalizeSpecies(body.species) || p.species || 'perro';
      const breed = body.breed != null ? clean(body.breed, 60) : (p.breed || '');
      let bio = p.bio || '';
      if (body.bio != null) {
        const bioRes = acceptedBio(body.bio);
        if (!bioRes.ok) return json({ error: bioRes.error }, 400);
        bio = bioRes.bio;
      }
      const emoji = clean(body.emoji, 8) || emojiForSpecies(species) || p.emoji;
      const avatarUrl = body.avatarUrl != null ? (clean(body.avatarUrl, 500) || p.avatar_url) : p.avatar_url;
      const size = body.size != null ? (normalizeSize(body.size) || null) : (p.size || null);
      let sex = p.sex || null;
      if (body.sex !== undefined) {
        const sexParsed = parsePetSex(body.sex);
        if (!sexParsed.ok) return json({ error: 'Sexo inválido' }, 400);
        sex = sexParsed.value;
      }
      const neutered = body.neutered !== undefined ? normalizeNeutered(body.neutered) : (p.neutered == null ? null : Number(p.neutered));
      let birthDate = p.birth_date || null;
      if (body.birthDate !== undefined) {
        const next = clean(body.birthDate, 10) || null;
        if (next && !isValidBirthDate(next, now)) return json({ error: 'La fecha de nacimiento no es válida' }, 400);
        birthDate = next;
      }
      const resolvedUsername = resolvePetUsernameUpdate(p.username, body.username);
      if (!resolvedUsername.ok) {
        return json({ error: resolvedUsername.error }, resolvedUsername.status);
      }
      const username = resolvedUsername.username;
      if (name !== p.name) {
        const takenName = await d1(env, 'SELECT id FROM pets WHERE LOWER(name) = LOWER(?) AND id != ?', [name, p.id]);
        if (takenName.length) return json({ error: 'Ya existe una mascota con ese nombre. Elegí otro nombre o usuario.' }, 409);
      }

      const isProtectorPet = !!p.profile_id;
      const allowed = isProtectorPet ? ['en_adopcion', 'en_recuperacion'] : ['en_casa', 'perdido'];
      let careStatus = p.care_status || (isProtectorPet ? 'en_adopcion' : 'en_casa');
      if (body.careStatus != null) {
        const nextStatus = clean(body.careStatus, 30);
        if (!allowed.includes(nextStatus)) {
          return json({ error: 'Ese estado no corresponde a este tipo de perfil' }, 400);
        }
        careStatus = nextStatus;
      }
      let adoptionStartedAt = p.adoption_started_at || null;
      if (careStatus === 'en_adopcion' && p.care_status !== 'en_adopcion') {
        adoptionStartedAt = now;
      } else if (careStatus !== 'en_adopcion') {
        adoptionStartedAt = null;
      }

      await d1(
        env,
        `UPDATE pets SET name = ?, username = ?, species = ?, breed = ?, bio = ?, emoji = ?, avatar_url = ?,
          care_status = ?, adoption_started_at = ?, birth_date = ?, size = ?, sex = ?, neutered = ?, age = ?
         WHERE id = ?`,
        [name, username, species, breed, bio, emoji, avatarUrl, careStatus, adoptionStartedAt, birthDate, size, sex, neutered, '', p.id]
      );
      const rows = await d1(env, 'SELECT * FROM pets WHERE id = ?', [p.id]);
      return json({ ok: true, pet: petRow(rows[0]) });
    }

    if (action === 'archivePet') {
      const p = await findOwnedPet(env, body.petId, userId);
      if (!p) return json({ error: 'Esa mascota no es tuya' }, 403);
      if (!p.profile_id) return json({ error: 'Solo se pueden archivar mascotas de un refugio' }, 400);
      await d1(env, 'UPDATE pets SET archived_at = ? WHERE id = ?', [now, p.id]);
      return json({ ok: true });
    }

    if (action === 'deletePet') {
      const p = await findOwnedPet(env, body.petId, userId);
      if (!p) return json({ error: 'Esa mascota no es tuya' }, 403);
      await ensurePetHandleAliasSchema(env);
      let existingAliases = [];
      try {
        existingAliases = await d1(env, 'SELECT old_username FROM pet_username_aliases WHERE pet_id = ?', [p.id]);
      } catch (_) {}
      const tombstones = petDeleteTombstoneRows(
        p.id,
        p.username,
        existingAliases.map((r) => r.old_username)
      );
      const reserve = tombstones.map((row) =>
        env.DB.prepare(PET_DELETE_TOMBSTONE_SQL).bind(row.oldUsername, row.petId, row.newUsername, now)
      );
      const remove = [
        env.DB.prepare("DELETE FROM follows WHERE target_type = 'pet' AND target_id = ?").bind(p.id),
        env.DB.prepare('DELETE FROM pets WHERE id = ?').bind(p.id),
      ];
      if (typeof env.DB.batch === 'function') {
        await env.DB.batch([...reserve, ...remove]);
      } else {
        for (const row of tombstones) {
          await d1(env, PET_DELETE_TOMBSTONE_SQL, [row.oldUsername, row.petId, row.newUsername, now]);
        }
        await d1(env, "DELETE FROM follows WHERE target_type = 'pet' AND target_id = ?", [p.id]);
        await d1(env, 'DELETE FROM pets WHERE id = ?', [p.id]);
      }
      return json({ ok: true, petId: p.id });
    }

    if (action === 'transferPetInternal') {
      await ensurePetTransferRequestsSchema(env);
      const p = await findOwnedPet(env, body.petId, userId);
      if (!p) return json({ error: PET_TRANSFER_FORBIDDEN }, 403);
      const target = clean(body.target, 20);
      if (target === 'page') {
        const profileId = clean(body.profileId, 80);
        if (!profileId) return json({ error: PET_TRANSFER_PAGE_REQUIRED }, 400);
        const owned = await d1(env, "SELECT id, type FROM profiles WHERE id = ? AND account_id = ?", [profileId, userId]);
        if (!owned[0] || owned[0].type !== 'protector') {
          return json({ error: PET_TRANSFER_PAGE_FORBIDDEN }, 403);
        }
        const mapped = remappedCareStatus(p.care_status, 'page');
        const adoptionStartedAt = mapped.careStatus === 'en_adopcion'
          ? (mapped.keepExistingAdoptionStart ? (p.adoption_started_at || now) : now)
          : null;
        await d1(
          env,
          'UPDATE pets SET profile_id = ?, care_status = ?, adoption_started_at = ? WHERE id = ? AND user_id = ?',
          [profileId, mapped.careStatus, adoptionStartedAt, p.id, userId]
        );
      } else if (target === 'personal') {
        if (!p.profile_id) return json({ error: 'Esta mascota ya está en Mis mascotas' }, 400);
        const mapped = remappedCareStatus(p.care_status, 'personal');
        await d1(
          env,
          'UPDATE pets SET profile_id = NULL, care_status = ?, adoption_started_at = NULL WHERE id = ? AND user_id = ?',
          [mapped.careStatus, p.id, userId]
        );
      } else {
        return json({ error: 'Destino inválido' }, 400);
      }
      await d1(
        env,
        "UPDATE pet_transfer_requests SET status = 'cancelled', cancelled_at = ? WHERE pet_id = ? AND status = 'pending'",
        [now, p.id]
      ).catch(() => {});
      const rows = await d1(env, 'SELECT * FROM pets WHERE id = ?', [p.id]);
      return json({ ok: true, pet: petRow(rows[0]), adoptedIncrement: false });
    }

    if (action === 'lookupTransferRecipient') {
      const found = await findTransferRecipient(env, body.identifier);
      if (found.error) return json({ error: found.error }, found.error === PET_TRANSFER_USER_NOT_FOUND ? 404 : 400);
      if (found.user.id === userId) return json({ error: PET_TRANSFER_SELF_ERROR }, 400);
      return json({ ok: true, user: publicTransferUser(found.user) });
    }

    if (action === 'createPetTransferRequest') {
      await ensurePetTransferRequestsSchema(env);
      const p = await findOwnedPet(env, body.petId, userId);
      if (!p) return json({ error: PET_TRANSFER_FORBIDDEN }, 403);
      const found = await findTransferRecipient(env, body.identifier);
      if (found.error) return json({ error: found.error }, found.error === PET_TRANSFER_USER_NOT_FOUND ? 404 : 400);
      if (found.user.id === userId) return json({ error: PET_TRANSFER_SELF_ERROR }, 400);
      const pending = await d1(env, "SELECT id FROM pet_transfer_requests WHERE pet_id = ? AND status = 'pending' LIMIT 1", [p.id]);
      if (pending[0]) return json({ error: PET_TRANSFER_PENDING_EXISTS }, 409);
      const id = `ptr-${now}-${Math.random().toString(36).slice(2, 8)}`;
      await d1(
        env,
        `INSERT INTO pet_transfer_requests
          (id, pet_id, sender_user_id, source_profile_id, recipient_user_id, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
        [id, p.id, userId, p.profile_id || null, found.user.id, now]
      );
      const sender = await d1(env, 'SELECT name, username FROM users WHERE id = ?', [userId]);
      const senderName = (sender[0] && (sender[0].name || sender[0].username)) || 'Alguien';
      const copy = transferRequestedCopy(senderName, p.name);
      await recordTransferActivity(env, {
        id: `act-${id}-req`,
        type: 'pet_transfer_requested',
        userId: found.user.id,
        petId: p.id,
        requestId: id,
        idempotencyKey: `pet-transfer-requested:${id}`,
        title: copy.title,
        body: copy.body,
        now,
        metadata: { requestId: id, petName: p.name, petUsername: p.username, petAvatar: p.avatar_url, senderName },
      });
      const rows = await d1(env, 'SELECT * FROM pet_transfer_requests WHERE id = ?', [id]);
      return json({ ok: true, request: transferRequestRow(rows[0]), user: publicTransferUser(found.user) });
    }

    if (action === 'respondPetTransfer') {
      await ensurePetTransferRequestsSchema(env);
      const requestId = clean(body.requestId, 80);
      const decision = clean(body.decision, 20);
      const rows = await d1(env, 'SELECT * FROM pet_transfer_requests WHERE id = ?', [requestId]);
      const req = rows[0];
      if (!req) return json({ error: PET_TRANSFER_STALE }, 404);
      if (req.recipient_user_id !== userId) return json({ error: 'No podés responder esta solicitud' }, 403);
      if (req.status !== 'pending') return json({ error: PET_TRANSFER_STALE }, 409);
      const petRows = await d1(env, 'SELECT * FROM pets WHERE id = ?', [req.pet_id]);
      const pet = petRows[0];
      if (!pet) return json({ error: PET_TRANSFER_STALE }, 409);
      if (decision === 'reject') {
        await d1(
          env,
          "UPDATE pet_transfer_requests SET status = 'rejected', responded_at = ? WHERE id = ? AND status = 'pending'",
          [now, req.id]
        );
        const actor = await d1(env, 'SELECT name, username FROM users WHERE id = ?', [userId]);
        const who = (actor[0] && (actor[0].username || actor[0].name)) || 'El usuario';
        const copy = transferRejectedCopy(who, pet.name);
        await recordTransferActivity(env, {
          id: `act-${req.id}-rej`,
          type: 'pet_transfer_rejected',
          userId: req.sender_user_id,
          petId: pet.id,
          requestId: req.id,
          idempotencyKey: `pet-transfer-rejected:${req.id}`,
          title: copy.title,
          body: copy.body,
          now,
          metadata: { requestId: req.id, petName: pet.name, petUsername: pet.username },
        });
        const updated = await d1(env, 'SELECT * FROM pet_transfer_requests WHERE id = ?', [req.id]);
        return json({ ok: true, request: transferRequestRow(updated[0]), pet: petRow(pet) });
      }
      if (decision !== 'accept') return json({ error: 'Decisión inválida' }, 400);
      if (!sameOwnerSnapshot(
        { userId: pet.user_id, profileId: pet.profile_id },
        { senderUserId: req.sender_user_id, sourceProfileId: req.source_profile_id }
      )) {
        return json({ error: PET_TRANSFER_STALE }, 409);
      }
      const mapped = remappedCareStatus(pet.care_status, 'personal');
      const statements = [
        env.DB.prepare('UPDATE pets SET user_id = ?, profile_id = NULL, care_status = ?, adoption_started_at = NULL WHERE id = ?').bind(userId, mapped.careStatus, pet.id),
        env.DB.prepare(
          "UPDATE pet_transfer_requests SET status = 'accepted', responded_at = ?, completed_at = ? WHERE id = ? AND status = 'pending'"
        ).bind(now, now, req.id),
      ];
      if (countsAsPageAdoption({ sourceProfileId: req.source_profile_id, kind: 'external' })) {
        const histId = `pt-${now}-${Math.random().toString(36).slice(2, 8)}`;
        statements.push(
          env.DB.prepare(
            `INSERT INTO pet_transfers (id, pet_id, from_profile_id, from_user_id, to_user_id, to_profile_id, created_at)
             VALUES (?, ?, ?, ?, ?, NULL, ?)`
          ).bind(histId, pet.id, req.source_profile_id, req.sender_user_id, userId, now)
        );
      }
      if (typeof env.DB.batch === 'function') {
        await env.DB.batch(statements);
      } else {
        await d1(env, 'UPDATE pets SET user_id = ?, profile_id = NULL, care_status = ?, adoption_started_at = NULL WHERE id = ?', [userId, mapped.careStatus, pet.id]);
        await d1(
          env,
          "UPDATE pet_transfer_requests SET status = 'accepted', responded_at = ?, completed_at = ? WHERE id = ? AND status = 'pending'",
          [now, now, req.id]
        );
        if (countsAsPageAdoption({ sourceProfileId: req.source_profile_id, kind: 'external' })) {
          const histId = `pt-${now}-${Math.random().toString(36).slice(2, 8)}`;
          await d1(
            env,
            `INSERT INTO pet_transfers (id, pet_id, from_profile_id, from_user_id, to_user_id, to_profile_id, created_at)
             VALUES (?, ?, ?, ?, ?, NULL, ?)`,
            [histId, pet.id, req.source_profile_id, req.sender_user_id, userId, now]
          );
        }
      }
      const actor = await d1(env, 'SELECT name, username FROM users WHERE id = ?', [userId]);
      const who = (actor[0] && (actor[0].username || actor[0].name)) || 'El usuario';
      const copy = transferAcceptedCopy(who, pet.name);
      await recordTransferActivity(env, {
        id: `act-${req.id}-acc`,
        type: 'pet_transfer_accepted',
        userId: req.sender_user_id,
        petId: pet.id,
        requestId: req.id,
        idempotencyKey: `pet-transfer-accepted:${req.id}`,
        title: copy.title,
        body: copy.body,
        now,
        metadata: { requestId: req.id, petName: pet.name, petUsername: pet.username },
      });
      const nextPet = await d1(env, 'SELECT * FROM pets WHERE id = ?', [pet.id]);
      const nextReq = await d1(env, 'SELECT * FROM pet_transfer_requests WHERE id = ?', [req.id]);
      return json({
        ok: true,
        request: transferRequestRow(nextReq[0]),
        pet: petRow(nextPet[0]),
        adoptedIncrement: countsAsPageAdoption({ sourceProfileId: req.source_profile_id, kind: 'external' }),
      });
    }

    if (action === 'cancelPetTransferRequest') {
      await ensurePetTransferRequestsSchema(env);
      const requestId = clean(body.requestId, 80);
      const rows = await d1(env, 'SELECT * FROM pet_transfer_requests WHERE id = ?', [requestId]);
      const req = rows[0];
      if (!req) return json({ error: PET_TRANSFER_STALE }, 404);
      if (req.sender_user_id !== userId) return json({ error: PET_TRANSFER_FORBIDDEN }, 403);
      if (req.status !== 'pending') return json({ error: PET_TRANSFER_STALE }, 409);
      await d1(
        env,
        "UPDATE pet_transfer_requests SET status = 'cancelled', cancelled_at = ? WHERE id = ? AND status = 'pending'",
        [now, req.id]
      );
      const updated = await d1(env, 'SELECT * FROM pet_transfer_requests WHERE id = ?', [req.id]);
      return json({ ok: true, request: transferRequestRow(updated[0]) });
    }

    if (action === 'petTransferDetail') {
      await ensurePetTransferRequestsSchema(env);
      const requestId = clean(body.requestId, 80);
      const rows = await d1(env, 'SELECT * FROM pet_transfer_requests WHERE id = ?', [requestId]);
      const req = rows[0];
      if (!req) return json({ error: PET_TRANSFER_STALE }, 404);
      if (req.sender_user_id !== userId && req.recipient_user_id !== userId) {
        return json({ error: 'No podés ver esta solicitud' }, 403);
      }
      const petRows = await d1(env, 'SELECT * FROM pets WHERE id = ?', [req.pet_id]);
      const sender = await d1(env, 'SELECT id, username, name, avatar_url FROM users WHERE id = ?', [req.sender_user_id]);
      let pageName = null;
      if (req.source_profile_id) {
        const page = await d1(env, 'SELECT name FROM profiles WHERE id = ?', [req.source_profile_id]);
        pageName = page[0]?.name || null;
      }
      return json({
        ok: true,
        request: transferRequestRow(req),
        pet: petRows[0] ? petRow(petRows[0]) : null,
        sender: publicTransferUser(sender[0]),
        sourcePageName: pageName,
      });
    }

    if (action === 'pendingPetTransfer') {
      await ensurePetTransferRequestsSchema(env);
      const p = await findOwnedPet(env, body.petId, userId);
      if (!p) return json({ error: PET_TRANSFER_FORBIDDEN }, 403);
      const rows = await d1(
        env,
        "SELECT * FROM pet_transfer_requests WHERE pet_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1",
        [p.id]
      );
      if (!rows[0]) return json({ ok: true, request: null });
      const rec = await d1(env, 'SELECT id, username, name, avatar_url FROM users WHERE id = ?', [rows[0].recipient_user_id]);
      return json({ ok: true, request: transferRequestRow(rows[0]), recipient: publicTransferUser(rec[0]) });
    }

    if (action === 'notifications') {
      const [likes, comments, reelLikes, reelComments, followsUser, followsPet, locations, birthdays, listingComments] = await Promise.all([
        d1(env, `SELECT l.created_at, u.id AS actor_id, u.username, u.name AS actor_name, u.avatar_url, p.id AS post_id, p.image AS post_image
           FROM likes l JOIN posts p ON p.id = l.post_id JOIN users u ON u.id = l.user_id
           WHERE p.user_id = ? AND l.user_id != ? ORDER BY l.created_at DESC LIMIT 20`, [userId, userId]),
        d1(env, `SELECT c.created_at, c.text, u.id AS actor_id, u.username, u.name AS actor_name, u.avatar_url, p.id AS post_id, p.image AS post_image
           FROM comments c JOIN posts p ON p.id = c.post_id JOIN users u ON u.id = c.user_id
           WHERE p.user_id = ? AND c.user_id != ? ORDER BY c.created_at DESC LIMIT 20`, [userId, userId]),
        d1(env, `SELECT rl.created_at, u.id AS actor_id, u.username, u.name AS actor_name, u.avatar_url, r.id AS reel_id, r.mux_playback_id
           FROM reel_likes rl JOIN reels r ON r.id = rl.reel_id JOIN users u ON u.id = rl.user_id
           WHERE r.user_id = ? AND rl.user_id != ? AND r.deleted_at IS NULL ORDER BY rl.created_at DESC LIMIT 20`, [userId, userId]),
        d1(env, `SELECT rc.created_at, rc.text, u.id AS actor_id, u.username, u.name AS actor_name, u.avatar_url, r.id AS reel_id, r.mux_playback_id
           FROM reel_comments rc JOIN reels r ON r.id = rc.reel_id JOIN users u ON u.id = rc.user_id
           WHERE r.user_id = ? AND rc.user_id != ? AND r.deleted_at IS NULL ORDER BY rc.created_at DESC LIMIT 20`, [userId, userId]),
        d1(env, `SELECT f.created_at, u.id AS actor_id, u.username, u.name AS actor_name, u.avatar_url
           FROM follows f JOIN users u ON u.id = f.user_id
           WHERE f.target_type = 'user' AND f.target_id = ? AND f.user_id != ? ORDER BY f.created_at DESC LIMIT 20`, [userId, userId]),
        d1(env, `SELECT f.created_at, pt.name AS pet_name, pt.id AS pet_id, u.id AS actor_id, u.username, u.name AS actor_name, u.avatar_url
           FROM follows f JOIN pets pt ON pt.id = f.target_id JOIN users u ON u.id = f.user_id
           WHERE f.target_type = 'pet' AND pt.user_id = ? AND f.user_id != ? ORDER BY f.created_at DESC LIMIT 20`, [userId, userId]),
        // Ubicaciones compartidas por visitantes (vía QR/chapita) en mis mascotas.
        // Notificación 100% gratuita: vive solo en D1, sin SMS.
        d1(env, `SELECT ls.id, ls.created_at, ls.lat, ls.lon, ls.accuracy, ls.sms_status, ls.actor_user_id,
                pt.id AS pet_id, pt.name AS pet_name, pt.emoji AS pet_emoji,
                u.name AS actor_name, u.username AS actor_username
           FROM location_shares ls JOIN pets pt ON pt.id = ls.pet_id
           LEFT JOIN users u ON u.id = ls.actor_user_id
           WHERE ls.owner_id = ? ORDER BY ls.created_at DESC LIMIT 20`, [userId]),
        d1(env, `SELECT id, type, user_id, pet_id, title, body, metadata, created_at
           FROM activity_events
           WHERE user_id = ? AND type IN ('birthday', 'pet_transfer_requested', 'pet_transfer_accepted', 'pet_transfer_rejected', 'lost_breed_match')
           ORDER BY created_at DESC LIMIT 20`, [userId]),
        d1(env, `SELECT c.created_at, c.text, u.id AS actor_id, u.username, u.name AS actor_name, u.avatar_url,
                l.id AS listing_id, l.title AS listing_title, l.images AS listing_images
           FROM listing_comments c JOIN listings l ON l.id = c.listing_id JOIN users u ON u.id = c.user_id
           WHERE l.user_id = ? AND c.user_id != ? ORDER BY c.created_at DESC LIMIT 20`, [userId, userId]),
      ]);
      const items = [
        ...likes.map((r) => ({ id: `like-${r.actor_id}-${r.post_id}-${r.created_at}`, type: 'like', actorId: r.actor_id, actorName: r.actor_name, actorUsername: r.username, actorAvatar: r.avatar_url || null, postId: r.post_id, postImage: r.post_image || null, createdAt: r.created_at })),
        ...comments.map((r) => ({ id: `comment-${r.actor_id}-${r.post_id}-${r.created_at}`, type: 'comment', actorId: r.actor_id, actorName: r.actor_name, actorUsername: r.username, actorAvatar: r.avatar_url || null, postId: r.post_id, postImage: r.post_image || null, text: (r.text || '').slice(0, 80), createdAt: r.created_at })),
        ...reelLikes.map((r) => ({ id: `rlike-${r.actor_id}-${r.reel_id}-${r.created_at}`, type: 'reel_like', actorId: r.actor_id, actorName: r.actor_name, actorUsername: r.username, actorAvatar: r.avatar_url || null, reelId: r.reel_id, postImage: getMuxThumbnail(r.mux_playback_id, { width: 160, height: 284 }), createdAt: r.created_at })),
        ...reelComments.map((r) => ({ id: `rcomment-${r.actor_id}-${r.reel_id}-${r.created_at}`, type: 'reel_comment', actorId: r.actor_id, actorName: r.actor_name, actorUsername: r.username, actorAvatar: r.avatar_url || null, reelId: r.reel_id, postImage: getMuxThumbnail(r.mux_playback_id, { width: 160, height: 284 }), text: (r.text || '').slice(0, 80), createdAt: r.created_at })),
        ...followsUser.map((r) => ({ id: `fu-${r.actor_id}-${r.created_at}`, type: 'follow_user', actorId: r.actor_id, actorName: r.actor_name, actorUsername: r.username, actorAvatar: r.avatar_url || null, createdAt: r.created_at })),
        ...followsPet.map((r) => ({ id: `fp-${r.actor_id}-${r.pet_id}-${r.created_at}`, type: 'follow_pet', actorId: r.actor_id, actorName: r.actor_name, actorUsername: r.username, actorAvatar: r.avatar_url || null, petId: r.pet_id, petName: r.pet_name, createdAt: r.created_at })),
        ...listingComments.map((r) => listingCommentActivityItem(r)),
        ...locations.map((r) => {
          const actorId = r.actor_user_id || null;
          const actorName = actorId ? displayPersonName({ name: r.actor_name, username: r.actor_username }) : null;
          return {
            id: `loc-${r.id}`,
            type: 'location',
            actorId,
            actorName: actorName || '',
            actorUsername: '',
            actorAvatar: null,
            petId: r.pet_id,
            petName: r.pet_name,
            petEmoji: r.pet_emoji,
            lat: r.lat,
            lon: r.lon,
            accuracy: r.accuracy,
            smsStatus: r.sms_status,
            createdAt: r.created_at,
          };
        }),
        ...birthdays.filter((r) => r.type === 'birthday').map((r) => {
          let meta = {};
          try { meta = r.metadata ? JSON.parse(r.metadata) : {}; } catch (_) { meta = {}; }
          return {
            id: r.id,
            type: 'birthday',
            actorId: r.user_id,
            actorName: meta.petName || '',
            actorUsername: '',
            actorAvatar: meta.petAvatar || null,
            petId: r.pet_id || meta.petId || null,
            petUsername: meta.petUsername || null,
            petName: meta.petName || null,
            petEmoji: meta.petEmoji || null,
            title: r.title,
            text: r.body || '',
            years: meta.years || null,
            createdAt: r.created_at,
          };
        }),
        ...groupLostBreedMatchEvents(
          birthdays.filter((r) => r.type === 'lost_breed_match').map((r) => {
            let meta = {};
            try { meta = r.metadata ? JSON.parse(r.metadata) : {}; } catch (_) { meta = {}; }
            return {
              id: r.id,
              actorUsername: meta.actorUsername || '',
              foundAlertId: meta.foundAlertId || '',
              lostAlertId: meta.lostAlertId || '',
              breedId: meta.breedId || '',
              placeId: meta.placeId || null,
              locality: meta.locality || null,
              locationKey: meta.locationKey || null,
              createdAt: r.created_at,
            };
          })
        ).map((g) => {
          const copy = lostBreedMatchActivityCopy({
            actorUsername: g.actorUsername,
            extraCount: g.extraCount,
            breedId: g.breedId,
          });
          return {
            id: g.id,
            type: 'lost_breed_match',
            actorId: null,
            actorName: g.actorUsername,
            actorUsername: g.actorUsername,
            actorAvatar: null,
            alertId: g.foundAlertIds.length <= 1 ? g.foundAlertId : null,
            title: copy.title,
            text: copy.body,
            breedId: g.breedId,
            extraCount: g.extraCount,
            createdAt: g.createdAt,
          };
        }),
        ...birthdays.filter((r) => String(r.type || '').startsWith('pet_transfer_')).map((r) => {
          let meta = {};
          try { meta = r.metadata ? JSON.parse(r.metadata) : {}; } catch (_) { meta = {}; }
          return {
            id: r.id,
            type: r.type,
            actorId: r.user_id,
            actorName: meta.senderName || '',
            actorUsername: '',
            actorAvatar: meta.petAvatar || null,
            petId: r.pet_id || meta.petId || null,
            petUsername: meta.petUsername || null,
            petName: meta.petName || null,
            requestId: meta.requestId || null,
            title: r.title,
            text: r.body || '',
            createdAt: r.created_at,
          };
        }),
      ].sort((a, b) => b.createdAt - a.createdAt).slice(0, 40);
      return json({ ok: true, notifications: items });
    }

    if (action === 'setPhone') {
      const raw = body.phone == null ? '' : String(body.phone).trim();
      if (!raw) {
        await d1(env, 'UPDATE users SET verified_phone = NULL WHERE id = ?', [userId]);
        return json({ ok: true, phone: null });
      }
      const phone = normalizePhone(raw);
      const ticket = String(body.ticket || '');
      const secret = otpSecret(env);
      if (!phone) return json({ error: 'Número de teléfono inválido' }, 400);
      if (!secret || !readPhoneTicket(secret, 'verify_phone', phone, ticket)) {
        return json({ error: 'Verificá el número con el código SMS' }, 400);
      }
      const taken = await findUsersByPhone(env, phone);
      if (taken[0] && taken[0].id !== userId) return json({ error: 'Ese teléfono ya está en uso' }, 409);
      await d1(env, 'UPDATE users SET verified_phone = ? WHERE id = ?', [phone, userId]);
      return json({ ok: true, phone });
    }

    if (action === 'updatePetContact') {
      const profileId = clean(body.profileId, 80);
      const parsed = parseOwnerContactFields(
        body.contactWhatsapp !== undefined ? body.contactWhatsapp : undefined,
        body.contactPhone !== undefined ? body.contactPhone : undefined
      );
      if (!parsed.ok) return json({ error: parsed.error }, 400);
      if (body.requireContact && !parsed.whatsapp && !parsed.phone) {
        return json({ error: 'Agregá un WhatsApp o un teléfono.' }, 400);
      }
      if (profileId) {
        const owned = await d1(env, 'SELECT * FROM profiles WHERE id = ? AND account_id = ?', [profileId, userId]);
        if (!owned[0]) return json({ error: 'Esa página no es tuya' }, 403);
        const nextWhatsapp = body.contactWhatsapp !== undefined ? parsed.whatsapp : owned[0].adoption_whatsapp;
        const nextPhone = body.contactPhone !== undefined ? parsed.phone : (owned[0].adoption_phone || owned[0].phone);
        const visible = body.petContactVisible !== undefined
          ? !!body.petContactVisible
          : Number(owned[0].pet_contact_visible) === 1;
        await d1(
          env,
          'UPDATE profiles SET adoption_whatsapp = COALESCE(?, adoption_whatsapp), adoption_phone = COALESCE(?, adoption_phone), phone = COALESCE(?, phone) WHERE id = ?',
          [nextWhatsapp, nextPhone, nextPhone, profileId]
        ).catch(() => {});
        await updateProfilePetContactVisible(env, profileId, visible);
        const rows = await d1(env, 'SELECT * FROM profiles WHERE id = ?', [profileId]);
        return json({ ok: true, profile: profileRow(rows[0], { includeAdoptionContact: true }) });
      }
      const current = await d1(env, 'SELECT * FROM users WHERE id = ?', [userId]);
      const prev = readUserContact(current[0]);
      const visible = body.petContactVisible !== undefined ? !!body.petContactVisible : prev.petContactVisible;
      await updateUserPetContact(env, userId, {
        whatsapp: body.contactWhatsapp !== undefined ? parsed.whatsapp : prev.contactWhatsapp,
        phone: body.contactPhone !== undefined ? parsed.phone : prev.contactPhone,
        visible,
      });
      const rows = await d1(env, 'SELECT * FROM users WHERE id = ?', [userId]);
      return json({ ok: true, user: publicUser(rows[0]) });
    }

    if (action === 'registerImage') {
      const url = clean(body.url, 500);
      const cfId = clean(body.cfId, 80) || null;
      const kind = clean(body.kind, 20) || 'post';
      if (!url) return json({ error: 'Falta la URL' }, 400);
      const id = `img-${now}-${Math.random().toString(36).slice(2, 8)}`;
      await d1(env, 'INSERT INTO images (id, user_id, cf_id, url, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)', [id, userId, cfId, url, kind, now]);
      return json({ ok: true, id });
    }

    return json({ error: 'Acción desconocida' }, 400);
  } catch (e) {
    return json({ error: `D1: ${e.message}` }, 502);
  }
}

// ============================================================
// UPLOAD (Cloudflare Images — FormData/Blob nativos del Worker)
// ============================================================

async function handleUpload(request, env) {
  const body = await request.json().catch(() => ({}));

  // Subir consume cuota de Cloudflare Images de la cuenta de Animaldex, así que
  // exige sesión. Antes el endpoint era anónimo.
  const userId = await authUser(request, env, body);
  if (!userId) return json({ error: 'Iniciá sesión para subir una imagen' }, 401);

  const ip = request.headers.get('CF-Connecting-IP') || request.headers.get('x-forwarded-for') || '';
  if (uploadLimited(userId, ip, Date.now())) {
    return json({ error: 'Demasiadas imágenes seguidas. Esperá un momento.' }, 429);
  }

  // El formato sale de los magic bytes, no de lo que declare el cliente.
  const checked = validateImageUpload(body.image);
  if (!checked.ok) return json({ error: checked.error }, checked.status);
  const { mime, ext, bytes } = checked;

  if (!env.CF_ACCOUNT_ID || !env.CF_IMAGES_TOKEN) {
    return json({ ok: true, provider: 'demo', url: String(body.image || ''), message: 'Cloudflare Images no configurado' });
  }

  const uploaded = await uploadCheckedImage(env, { mime, ext, bytes });
  if (!uploaded.ok) return json({ error: uploaded.error }, 502);
  return json({ ok: true, provider: 'cloudflare', url: uploaded.url, id: uploaded.id });
}

/** Sube bytes ya validados por validateImageUpload a Cloudflare Images. */
async function uploadCheckedImage(env, { mime, ext, bytes }) {
  try {
    const blob = new Blob([bytes], { type: mime });
    const form = new FormData();
    form.append('file', blob, storageFilename(ext));

    const resp = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/images/v1`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.CF_IMAGES_TOKEN}` },
      body: form,
    });
    const result = await resp.json();
    if (!resp.ok || !result.success) {
      const msg = (result.errors && result.errors[0] && result.errors[0].message) || 'error al subir a Cloudflare Images';
      return { ok: false, error: `Cloudflare: ${msg}` };
    }
    const variants = result.result.variants || [];
    const url = variants.find((v) => /\/public$/.test(v)) || variants[0];
    return { ok: true, url, id: result.result.id };
  } catch (e) {
    return { ok: false, error: `No se pudo subir la imagen: ${e.message}` };
  }
}

function adoptionDeps() {
  return {
    d1,
    json,
    clean,
    authUser,
    ALERT_SELECT,
    attachLikedFlags,
    requestTerritoryCondition,
    uploadCheckedImage,
    uploadLimited,
  };
}

// ============================================================
// SMS OTP — Programmable SMS (NO Twilio Verify).
// Secrets requeridos (NO configurados en esta implementación):
//   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER, OTP_SECRET
// Sin ellos el envío responde 503 y NUNCA se revela el código.
// ============================================================

async function latestOtpChallenge(env, phone, purpose) {
  const rows = await d1(
    env,
    'SELECT * FROM otp_challenges WHERE phone = ? AND purpose = ? ORDER BY created_at DESC LIMIT 1',
    [phone, purpose]
  );
  return rows[0] || null;
}

async function handleSms(request, env) {
  const body = await request.json().catch(() => ({}));
  const action = clean(body.action, 20);
  const purpose = body.purpose === 'verify_phone' ? 'verify_phone' : 'signup';
  const now = Date.now();
  const secret = otpSecret(env);
  const ip = request.headers.get('CF-Connecting-IP') || request.headers.get('x-forwarded-for') || '';

  try {
    await ensureAuthSchema(env);

    if (action === 'status') {
      return json({ ok: true, available: smsConfigured(env) });
    }

    if (action === 'send') {
      const phone = normalizePhone(body.phone);
      if (!phone) return json({ error: 'Número de teléfono inválido' }, 400);
      if (!smsConfigured(env)) return json({ error: 'SMS no disponible' }, 503);
      if (otpIpLimited(ip, now)) {
        return json({ error: 'Demasiados envíos. Probá de nuevo más tarde.' }, 429);
      }
      if (purpose === 'signup') {
        const existing = await findUsersByPhone(env, phone);
        if (existing[0]) return json({ error: 'Ese teléfono ya está en uso' }, 409);
      }

      const latest = await latestOtpChallenge(env, phone, purpose);
      const state = otpRowState(latest);
      const allowed = canSendOtp(state, now);
      if (!allowed.ok) return json({ error: allowed.error }, 429);

      const next = nextSendState(state, now);
      const code = String(100000 + Math.floor(Math.random() * 900000));
      const codeHash = hashOtpCode(secret, phone, purpose, code);
      const id = next.fresh || !latest
        ? `otp-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
        : latest.id;

      if (next.fresh || !latest) {
        await d1(
          env,
          `INSERT INTO otp_challenges
            (id, phone, purpose, code_hash, send_count, attempt_count, last_sent_at, expires_at, verified_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
          [id, phone, purpose, codeHash, next.sendCount, 0, next.lastSentAt, next.expiresAt, next.createdAt]
        );
      } else {
        await d1(
          env,
          `UPDATE otp_challenges
           SET code_hash = ?, send_count = ?, attempt_count = 0, last_sent_at = ?, expires_at = ?
           WHERE id = ?`,
          [codeHash, next.sendCount, next.lastSentAt, next.expiresAt, id]
        );
      }

      const sent = await sendTwilioSms(env, phone, `Tu código de verificación de Animaldex es: ${code} 🐾`);
      if (!sent.ok) return json({ error: 'No se pudo enviar el SMS' }, 502);
      return json({
        ok: true,
        retryAfter: Math.ceil(OTP_RESEND_GAP_MS / 1000),
        expiresIn: Math.ceil(OTP_TTL_MS / 1000),
      });
    }

    if (action === 'verify') {
      const phone = normalizePhone(body.phone);
      const code = String(body.code || '').trim();
      if (!phone) return json({ error: 'Número de teléfono inválido' }, 400);
      if (!secret) return json({ error: 'SMS no disponible' }, 503);
      if (!/^\d{6}$/.test(code)) return json({ error: 'Código incorrecto' }, 400);

      const latest = await latestOtpChallenge(env, phone, purpose);
      const state = otpRowState(latest);
      const allowed = canAttemptOtp(state, now);
      if (!allowed.ok) return json({ error: allowed.error }, 400);

      const expected = hashOtpCode(secret, phone, purpose, code);
      if (!hashesEqual(expected, latest.code_hash)) {
        await d1(env, 'UPDATE otp_challenges SET attempt_count = attempt_count + 1 WHERE id = ?', [latest.id]);
        const after = await d1(env, 'SELECT attempt_count FROM otp_challenges WHERE id = ?', [latest.id]);
        if ((after[0]?.attempt_count || 0) >= OTP_MAX_ATTEMPTS) {
          return json({ error: 'Demasiados intentos. Solicitá un código nuevo.' }, 429);
        }
        return json({ error: 'Código incorrecto' }, 400);
      }

      await d1(env, 'UPDATE otp_challenges SET verified_at = ? WHERE id = ?', [now, latest.id]);
      const exp = now + OTP_TICKET_TTL_MS;
      const ticket = signPhoneTicket(secret, purpose, phone, exp);
      return json({ ok: true, verified: true, phone, ticket, exp });
    }

    return json({ error: 'Acción desconocida' }, 400);
  } catch (e) {
    return json({ error: `SMS: ${e.message}` }, 502);
  }
}

// ============================================================
// Entry point
// ============================================================

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const url = new URL(request.url);
    try {
      if (url.pathname === '/auth') return await handleAuth(request, env);
      if (url.pathname === '/db') return await handleDb(request, env, ctx);
      if (url.pathname === '/geo') return await handleGeo(request, env, json, authUser);
      if (url.pathname === '/upload') return await handleUpload(request, env);
      if (url.pathname === '/mux/webhook') return await handleMuxWebhook(request, env, json);
      if (url.pathname === '/sms') return await handleSms(request, env);
      if (url.pathname === '/' || url.pathname === '/health') {
        return json({ ok: true, service: 'animaldex-api', time: Date.now() });
      }
      return json({ error: 'Ruta no encontrada' }, 404);
    } catch (e) {
      return json({ error: `Worker: ${e.message}` }, 500);
    }
  },

  async scheduled(event, env) {
    const nowMs = event && event.scheduledTime ? Number(event.scheduledTime) : Date.now();
    // */5 * * * * → flush, un lote de publicaciones vencidas y la cola de imágenes.
    // 0 11 * * * → tareas diarias (y un flush extra).
    if (scheduledJobKind(event && event.cron) === 'push_flush') {
      try {
        await flushDuePushBatches(env, notifyUserPush, nowMs);
      } catch (e) {
        console.log('push-batches', e && e.message);
      }
      try {
        // Dos pasadas de 5, solo si la primera vino llena. Presupuesto corto.
        await processPendingImageDeletions(env, adoptionDeps(), nowMs, { maxPasses: 2, budgetMs: 4_000 });
      } catch (e) {
        console.log('adoption-image-cleanup', e && e.message);
      }
      return;
    }
    try {
      await runPersonalPetBirthdays(env, nowMs);
    } catch (e) {
      console.log('pet-birthday-cron', e && e.message);
    }
    try {
      await runAlertRenewalReminders(env, nowMs);
    } catch (e) {
      console.log('alert-renew-cron', e && e.message);
    }
    try {
      await processPushReceipts(env, nowMs);
    } catch (e) {
      console.log('push-receipts', e && e.message);
    }
    try {
      await flushDuePushBatches(env, notifyUserPush, nowMs);
    } catch (e) {
      console.log('push-batches', e && e.message);
    }
    try {
      await runReelCleanup(env, nowMs);
    } catch (e) {
      console.log('reel-cleanup', e && e.message);
    }
    try {
      await runStoryCleanup(env, nowMs);
    } catch (e) {
      console.log('story-cleanup', e && e.message);
    }
    try {
      // Una sola pasada: el cron de 5 minutos es el que drena la cola.
      await processPendingImageDeletions(env, adoptionDeps(), nowMs, { maxPasses: 1, budgetMs: 4_000 });
    } catch (e) {
      console.log('adoption-image-cleanup', e && e.message);
    }
  },
};
