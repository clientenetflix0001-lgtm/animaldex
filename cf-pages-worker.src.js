// ============================================================
// Animaldex — Cloudflare Pages "Advanced Mode" Worker
// ============================================================
// Reemplaza al middleware.js + api/og.js de Vercel (que ya no se usan
// en este hosting). Este único archivo:
//
// 1) Detecta bots de redes sociales (WhatsApp, Facebook, Twitter...)
//    y les sirve HTML con meta etiquetas Open Graph (foto + título)
//    para los enlaces /p/:id, /pet/:id, /a/:id, /m/:id y la portada.
// 2) Para el resto de las visitas (usuarios reales), sirve los
//    archivos estáticos generados por `expo export` normalmente,
//    con fallback a index.html para las rutas de la SPA (mismo
//    comportamiento que el "rewrites" de vercel.json).
//
// Consulta D1 vía la API HTTP de Cloudflare (mismo mecanismo que ya
// usaba api/og.js en Vercel) usando un token guardado como secreto de
// Pages (CF_D1_TOKEN). Nota: "wrangler pages deploy" no admite un
// wrangler.toml en ruta personalizada, y el wrangler.toml de la raíz
// ya pertenece al Worker del backend (animaldex-api) — por eso este
// Worker de Pages NO usa binding nativo a D1, para no tener que tocar
// esa configuración.
//
// IMPORTANTE: este archivo es la FUENTE. Antes de cada deploy hay que
// copiarlo a dist/_worker.js (expo export borra dist/ por completo en
// cada build). Ver scripts/deploy-cf-pages.sh.
// ============================================================

// ---------- Android App Links: Digital Asset Links ----------
// Se sirve en /.well-known/assetlinks.json para verificar la asociación
// entre este dominio y la app Android (package com.lucasap123.animaldex).
// El SHA-256 de EAS/Preview (upload keystore) DEBE conservarse para que
// la APK Preview siga verificando. Play App Signing usa OTRO certificado:
// hay que AÑADIR su huella, no reemplazar la de EAS. Conviven:
// 1) EAS/Preview (upload)
// 2) SHA copiado de Play Console
// 3) SHA del APK instalado desde Play Internal Testing (pm get-app-links)
// Dominio público oficial. OG/canonical de la red principal usan este origin,
// aunque la visita llegue por animaldex-web.pages.dev (legacy, sin redirect).
const PUBLIC_WEB_ORIGIN = 'https://animaldex.com';
// Animaldex Adopciones. El muro canónico es /saltacapital en este host.
// animaldex.com/adopciones/... redirige acá. No es una base ni un Worker nuevos.
const ADOPTIONS_ORIGIN = 'https://adopciones.animaldex.com';
const ADOPTIONS_HOST = 'adopciones.animaldex.com';
const ADOPTIONS_GA4_ID = 'G-W0D1L1BDJL';
const ADOPTIONS_OG_PATH = '/og/animaldex-adopciones-og-v2.jpg';
const ADOPTIONS_OG_IMAGE = `${ADOPTIONS_ORIGIN}${ADOPTIONS_OG_PATH}`;
const ADOPTIONS_OG_IMAGE_WIDTH = 1200;
const ADOPTIONS_OG_IMAGE_HEIGHT = 630;
const ADOPTIONS_OG_IMAGE_TYPE = 'image/jpeg';

/** HTML estático de Play/privacidad. Se sirve ANTES de OG y de la SPA. */
function legalPageAssetPath(pathname) {
  const p = String(pathname || '').replace(/\/+$/, '') || '/';
  // Pages hace 308 de *.html → sin extensión. Pedir la pretty URL.
  if (p === '/privacidad') return '/legal/privacidad';
  if (p === '/eliminar-cuenta') return '/legal/eliminar-cuenta';
  if (p === '/seguridad-infantil') return '/legal/seguridad-infantil';
  return null;
}

function looksLikeSpaShell(html) {
  const s = String(html || '');
  return s.includes('<div id="root"') && /<script\b/i.test(s);
}

function isStaticAssetPathname(pathname) {
  const p = String(pathname || '');
  return (
    p === '/favicon.ico' ||
    p === '/robots.txt' ||
    p.startsWith('/_expo/') ||
    p.startsWith('/assets/') ||
    p.startsWith('/vendor_modules/') ||
    p.startsWith('/legal/') ||
    p.startsWith('/og/') ||
    p.startsWith('/.well-known/')
  );
}

function injectAdoptionsGa4IntoSpa(html) {
  const s = String(html || '');
  if (s.includes(`googletagmanager.com/gtag/js?id=${ADOPTIONS_GA4_ID}`)) return s;
  const snippet = `
  <!-- Google tag (gtag.js) -->
  <script>
    window.__adxInitialLanding = window.__adxInitialLanding || {
      pathname: window.location.pathname || '/',
      search: window.location.search || '',
      referrer: document.referrer || ''
    };
    try {
      if (window.localStorage && window.localStorage.getItem('adx_analytics_consent') === 'denied') {
        window['ga-disable-${ADOPTIONS_GA4_ID}'] = true;
      }
    } catch (e) {}
    window.dataLayer = window.dataLayer || [];
    function gtag(){dataLayer.push(arguments);}
    if (!window['ga-disable-${ADOPTIONS_GA4_ID}'] && !window.__adxGa4Configured) {
      window.__adxGa4Configured = true;
      gtag('consent', 'default', {
        ad_storage: 'denied',
        ad_user_data: 'denied',
        ad_personalization: 'denied',
        analytics_storage: 'granted'
      });
      gtag('js', new Date());
      gtag('config', '${ADOPTIONS_GA4_ID}', {
        send_page_view: false,
        allow_google_signals: false,
        allow_ad_personalization_signals: false
      });
    }
  </script>
  <script async src="https://www.googletagmanager.com/gtag/js?id=${ADOPTIONS_GA4_ID}"></script>
`;
  if (s.includes('</head>')) return s.replace('</head>', `${snippet}</head>`);
  return snippet + s;
}

/**
 * HTML de la SPA vía ASSETS. Cloudflare Pages hace 308 de `*.html` a la pretty URL:
 * pedir `/index.html` devuelve 308 → `/` con cuerpo vacío. `redirect: 'manual'` evita seguirlo.
 */
async function fetchSpaShellHtml(env, origin) {
  const init = { method: 'GET', redirect: 'manual' };
  for (const path of ['/saltacapital', '/']) {
    const res = await env.ASSETS.fetch(new Request(new URL(path, origin).toString(), init));
    if (res.status >= 300 && res.status < 400) continue;
    if (!res.ok) continue;
    const html = await res.text();
    if (looksLikeSpaShell(html)) return html;
  }
  return '';
}

const ASSETLINKS_JSON = JSON.stringify([
  {
    relation: ['delegate_permission/common.handle_all_urls'],
    target: {
      namespace: 'android_app',
      package_name: 'com.lucasap123.animaldex',
      sha256_cert_fingerprints: [
        'AF:CE:8E:B1:04:D3:4C:6F:DF:61:C3:5F:15:73:3D:58:D9:F3:AE:90:41:2F:BA:BE:0C:FC:FB:C9:C0:C5:17:E6',
        '9D:2A:54:C2:2D:DA:99:C0:39:BB:A2:73:B5:B3:8A:80:2D:22:05:D8:E2:7B:1D:6C:20:30:F9:58:51:8B:44:46',
        '6B:C8:C8:C8:84:F6:8A:46:8E:F6:BA:A2:AB:5D:D1:FF:FB:DC:90:EF:A6:BE:12:20:C4:F1:C2:69:94:45:74:F3',
      ],
    },
  },
]);

const BOT_RE =
  /facebookexternalhit|facebot|facebookcatalog|meta-externalagent|meta-externalads|twitterbot|whatsapp|telegrambot|linkedinbot|slackbot|slack-imgproxy|discordbot|pinterest|googlebot|bingbot|yandex|baiduspider|vkshare|redditbot|applebot|flipboard|tumblr|skypeuripreview|nuzzel|quora|bitlybot|embedly|iframely|snap url preview|viber|line-poker|kakaotalk|google-pagerenderer|preview/i;

const ANIMALDEX_OG_IMAGE = 'https://placedog.net/600/600?id=12';

// ---------- RNG determinista (idéntico a lib/data.ts, para posts demo) ----------
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

const PETS = [
  { id: 'p1', name: 'Luna', species: 'perro', breed: 'Golden Retriever', emoji: '🐕', bio: 'Experta en atrapar pelotas y robar corazones 🎾💛', avatarSeed: 11 },
  { id: 'p2', name: 'Michi', species: 'gato', breed: 'Siamés', emoji: '🐱', bio: 'Juez supremo de la casa. Acepto tributos en atún 🐟', avatarSeed: 22 },
  { id: 'p3', name: 'Rocky', species: 'perro', breed: 'Bulldog Francés', emoji: '🐶', bio: 'Ronco cuando duermo y también cuando estoy despierto 😤', avatarSeed: 33 },
  { id: 'p4', name: 'Nube', species: 'conejo', breed: 'Holandés enano', emoji: '🐰', bio: 'Saltarina profesional. Las zanahorias son vida 🥕', avatarSeed: 44 },
  { id: 'p5', name: 'Kiwi', species: 'loro', breed: 'Guacamayo', emoji: '🦜', bio: 'Sé decir 47 palabras y ninguna es "silencio" 🗣️', avatarSeed: 55 },
  { id: 'p6', name: 'Simba', species: 'gato', breed: 'Atigrado naranja', emoji: '🐈', bio: 'El rey león de departamento. Rugido nivel: miau 🦁', avatarSeed: 66 },
  { id: 'p7', name: 'Max', species: 'perro', breed: 'Labrador', emoji: '🐕', bio: 'Buen chico certificado ⭐ Nadador olímpico de piscinas inflables', avatarSeed: 77 },
  { id: 'p8', name: 'Coco', species: 'perro', breed: 'Poodle', emoji: '🐩', bio: 'Mi peinado cuesta más que tu café ✨🐩', avatarSeed: 88 },
  { id: 'p9', name: 'Pelusa', species: 'hámster', breed: 'Sirio dorado', emoji: '🐹', bio: 'Corro 5km cada noche en mi rueda. Atleta de élite 🏃', avatarSeed: 99 },
  { id: 'p10', name: 'Toby', species: 'perro', breed: 'Beagle', emoji: '🐶', bio: 'Detective de olores. Ningún snack está a salvo 🔍', avatarSeed: 110 },
  { id: 'p11', name: 'Mia', species: 'gato', breed: 'Persa', emoji: '🐈‍⬛', bio: 'Elegancia, pelo y desdén en partes iguales 👑', avatarSeed: 121 },
  { id: 'p12', name: 'Bruno', species: 'perro', breed: 'Pastor Alemán', emoji: '🦮', bio: 'Guardián del hogar y de las galletas 🍪🛡️', avatarSeed: 132 },
  { id: 'p13', name: 'Olivia', species: 'gato', breed: 'Bengalí', emoji: '🐱', bio: 'Mitad gata, mitad leopardo, 100% caos 🐆', avatarSeed: 143 },
  { id: 'p14', name: 'Chispa', species: 'perro', breed: 'Corgi', emoji: '🐕', bio: 'Patas cortas, sueños grandes 🚀', avatarSeed: 154 },
];

const CAPTIONS = {
  perro: [
    'Día de parque con mi humana favorita 🌳🎾 #VidaDePerro',
    '¿Alguien dijo P-A-S-E-O? 👂🐾',
    'Modo siesta activado después de correr toda la mañana 😴',
    'Nuevo juguete, mismo destino: destruido en 10 minutos 🧸💥',
    'Ese momento incómodo cuando el veterinario dice que estoy "llenito" 🙄',
    'Hoy aprendí a dar la pata... por quinta vez esta semana 🐾✋',
    'Baño terminado. Dignidad: en recuperación 🛁',
    'Vigilando la casa (desde el sofá, con los ojos cerrados) 🛋️',
    'Encontré un charco. Mi humano encontró un problema 💦😅',
    'La cara que pongo cuando escucho la bolsa de croquetas 👀',
  ],
  gato: [
    'He decidido que esta caja es mi nuevo hogar 📦',
    'Desperté a mi humano a las 4am. Misión cumplida 😼',
    'El sol se mueve, yo me muevo con él ☀️ #SiestaProfesional',
    'Tiré un vaso de la mesa. Fue arte performático 🎨',
    'Hoy ignoré a todos con mucho éxito 💅',
    'Mi humano compró una cama de $50. Yo elegí la bolsa de papel 🛍️',
    'Reunión importante en el techo del vecino a las 3pm 🐾',
    'Modo pan de molde activado 🍞',
    'Las plantas de la casa ya saben quién manda 🌿😹',
    'Ronroneo nivel: motor de tractor 🚜💤',
  ],
  conejo: [
    'Zanahoria del día conseguida 🥕✨',
    'Salto triple con giro. Los jueces dieron 10/10 🤸',
    'Mis orejas escucharon que abriste la nevera 👂',
    'Binky de felicidad porque sí 🐰💫',
    'Escondida entre los cojines, nadie me encontrará 🛋️',
    'Hora de mordisquear todo lo que encuentre 🦷',
  ],
  loro: [
    '¡HOLA! ¡HOLA! ¡HOLA! (me encanta esa palabra) 🗣️',
    'Aprendí a imitar el timbre. Mis humanos ya no confían en nada 🔔😈',
    'Semillas de girasol: la moneda oficial de esta casa 🌻',
    'Cantando a las 6am porque el mundo necesita mi arte 🎶',
    'Hoy volé por toda la sala. Turbulencia leve, aterrizaje perfecto ✈️',
    'Bailando al ritmo de la cumbia con mi humano 💃🦜',
  ],
  hámster: [
    'Llené mis cachetes con provisiones para el invierno... en verano 🐹',
    'Corrí 5km en mi rueda. ¿Adónde llegué? A ningún lado, pero feliz 🎡',
    'Remodelé mi casa: todo el aserrín en una esquina 🏗️',
    'Semilla encontrada. Día perfecto 🌻',
    'Escapé 10 minutos. Fui leyenda. Me encontraron en la pantufla 🥿',
    'Mi túnel nuevo es una obra maestra de la ingeniería 🚇',
  ],
};

function petImage(species, seed, size) {
  size = size || 600;
  const n = Math.abs(seed) % 900;
  switch (species) {
    case 'perro':
      return `https://placedog.net/${size}/${size}?id=${(n % 200) + 1}`;
    case 'gato':
      return `https://loremflickr.com/${size}/${size}/cat?lock=${n}`;
    case 'conejo':
      return `https://loremflickr.com/${size}/${size}/rabbit,bunny?lock=${n}`;
    case 'loro':
      return `https://loremflickr.com/${size}/${size}/parrot?lock=${n}`;
    default:
      return `https://loremflickr.com/${size}/${size}/hamster,rodent?lock=${n}`;
  }
}

function makePostMeta(seed, forcePet) {
  const rng = mulberry32(seed * 7919 + 4231);
  const pet = forcePet || PETS[Math.floor(rng() * PETS.length)];
  const captions = CAPTIONS[pet.species];
  const caption = captions[Math.floor(rng() * captions.length)];
  const imgSeed = Math.floor(rng() * 900) + seed;
  return { pet, caption, image: petImage(pet.species, imgSeed, 600) };
}

function resolvePostMeta(postId, d) {
  if (d) {
    try {
      // atob (Workers runtime) en vez de Buffer (Node) — base64url simple.
      const b64 = String(d).replace(/-/g, '+').replace(/_/g, '/');
      const json = decodeURIComponent(
        Array.prototype.map
          .call(atob(b64), (c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0'))
          .join('')
      );
      const o = JSON.parse(json);
      const pet = PETS.find((p) => p.id === o.petId);
      if (pet && o.image) return { pet, caption: o.caption || '', image: o.image };
    } catch {
      /* enlace corrupto → seguir con el ID */
    }
  }
  if (!postId) return null;
  let m = String(postId).match(/^feed-(\d+)$/);
  if (m) return makePostMeta(Number(m[1]));
  m = String(postId).match(/^explore-(\d+)$/);
  if (m) return makePostMeta(Number(m[1]) + 50000);
  m = String(postId).match(/^pet-(p\d+)-(\d+)$/);
  if (m) {
    const pet = PETS.find((p) => p.id === m[1]);
    if (!pet) return null;
    const base = hashStr(pet.id) % 10000;
    return makePostMeta(base + Number(m[2]) * 17, pet);
  }
  return null;
}

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function ogHtml({ title, description, image, url, imageWidth, imageHeight, imageType, imageSecureUrl }) {
  const width = imageWidth || 600;
  const height = imageHeight || 600;
  const secure = imageSecureUrl
    ? `\n  <meta property="og:image:secure_url" content="${esc(imageSecureUrl)}" />`
    : '';
  const type = imageType
    ? `\n  <meta property="og:image:type" content="${esc(imageType)}" />`
    : '';
  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <title>${esc(title)}</title>
  <meta name="description" content="${esc(description)}" />
  <meta property="og:site_name" content="Animaldex" />
  <meta property="og:type" content="article" />
  <meta property="og:title" content="${esc(title)}" />
  <meta property="og:description" content="${esc(description)}" />
  <meta property="og:image" content="${esc(image)}" />${secure}
  <meta property="og:image:width" content="${width}" />
  <meta property="og:image:height" content="${height}" />${type}
  <meta property="og:url" content="${esc(url)}" />
  <link rel="canonical" href="${esc(url)}" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${esc(title)}" />
  <meta name="twitter:description" content="${esc(description)}" />
  <meta name="twitter:image" content="${esc(image)}" />
</head>
<body>
  <p><a href="${esc(url)}">${esc(title)}</a></p>
  <p>${esc(description)}</p>
  <img src="${esc(image)}" alt="${esc(title)}" width="300" />
</body>
</html>`;
}

// ---------- D1 vía API HTTP de Cloudflare (token en env.CF_D1_TOKEN) ----------
async function d1Query(env, sql, params) {
  try {
    if (!env.CF_D1_TOKEN || !env.CF_ACCOUNT_ID || !env.CF_D1_DATABASE_ID) return [];
    const resp = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/d1/database/${env.CF_D1_DATABASE_ID}/query`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.CF_D1_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ sql, params }),
      }
    );
    const json = await resp.json();
    if (!json.success) return [];
    return json.result[0] ? json.result[0].results || [] : [];
  } catch {
    return [];
  }
}

// ---------- Animaldex Adopciones (/adopciones/:city[/:id]) ----------
// Copia mínima de lib/adoptionLocalities.ts (este archivo no importa TS):
// mantener sincronizado. Un slug desconocido usa la localidad por defecto,
// igual que la SPA.
const ADOPTION_LOCALITIES = { saltacapital: { slug: 'saltacapital', locality: 'Salta Capital' } };
const DEFAULT_ADOPTION_SLUG = 'saltacapital';
const ADOPTION_SUBPATHS = new Set(['publicar', 'mis-publicaciones', 'gestionar']);
const ADOPTION_PATH_RE = /^\/adopciones(?:\/([a-z0-9-]+)(?:\/([A-Za-z0-9_-]{1,80}))?)?\/?$/i;

function adoptionLocality(slug) {
  return ADOPTION_LOCALITIES[String(slug || '').toLowerCase()] || ADOPTION_LOCALITIES[DEFAULT_ADOPTION_SLUG];
}

function adoptionWallMeta(place) {
  return {
    title: `Adopciones en ${place.locality} · Animaldex 💜`,
    description: `Mascotas que buscan familia en ${place.locality}. Mirá las publicaciones, difundilas o publicá una mascota en adopción.`,
    image: ADOPTIONS_OG_IMAGE,
    imageSecureUrl: ADOPTIONS_OG_IMAGE,
    imageWidth: ADOPTIONS_OG_IMAGE_WIDTH,
    imageHeight: ADOPTIONS_OG_IMAGE_HEIGHT,
    imageType: ADOPTIONS_OG_IMAGE_TYPE,
    url: `${ADOPTIONS_ORIGIN}/${place.slug}`,
  };
}

function adoptionPostPublicUrl(place, alertId) {
  return `${ADOPTIONS_ORIGIN}/${place.slug}/${encodeURIComponent(alertId)}`;
}

// Descripción pública de la publicación para og:description y twitter:description.
// 200 code points: WhatsApp y Facebook muestran alrededor de ese largo.
// Array.from no parte un emoji en el medio. Si se corta, se hace en un espacio.
function adoptionOgDescription(raw, fallback) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!text) return fallback;
  const limit = 200;
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  let cut = chars.slice(0, limit).join('');
  const lastSpace = cut.lastIndexOf(' ');
  if (lastSpace >= 140) cut = cut.slice(0, lastSpace);
  cut = cut.replace(/[\s.,;:]+$/u, '');
  return `${cut}…`;
}

async function buildOgMeta(request, env, url) {
  const origin = PUBLIC_WEB_ORIGIN;
  const pathname = url.pathname;
  let meta = null;

  const petMatch = pathname.match(/^\/pet\/([^/]+)\/?$/);
  const alertMatch = pathname.match(/^\/a\/([^/]+)\/?$/);
  const listingMatch = pathname.match(/^\/m\/([^/]+)\/?$/);
  const reelMatch = pathname.match(/^\/r\/([^/]+)\/?$/);
  const postMatch = pathname.match(/^\/p\/([^/]+)\/?$/);
  const adoptionMatch = pathname.match(ADOPTION_PATH_RE);
  const adoptionPlace = adoptionMatch ? adoptionLocality(adoptionMatch[1]) : null;
  const adoptionPostId =
    adoptionMatch && adoptionMatch[2] && !ADOPTION_SUBPATHS.has(adoptionMatch[2].toLowerCase())
      ? decodeURIComponent(adoptionMatch[2])
      : '';
  const handleMatch = pathname.match(/^\/([a-z0-9_.]{3,20})\/?$/i);
  // Keep in sync with lib/publicHandles.ts and worker/index.js
  const reserved = new Set([
    'p', 'pet', 'a', 'm', 'r', 'login', 'register', 'auth', 'feed', 'reels', 'alerts', 'alertas',
    'marketplace', 'mercado', 'admin', 'api', 'crear', 'mascotas', 'actividad', 'perfil', 'explorar',
    'verificar', 'escanear', 'entrar', 'tienda', 'vender', 'user', 'users', 'assets', '_expo',
    'index', 'home', 'app', 'www', 'static', 'public', 'nueva-mascota', 'editar-perfil',
    'editar-perfil-publico', 'crear-alerta', 'mis-alertas', 'mis-productos', 'mercado-favoritos', 'favicon.ico', 'robots.txt',
    'well-known', 'privacidad', 'eliminar-cuenta', 'seguridad-infantil', 'adopciones',
  ]);

  if (petMatch) {
    const id = decodeURIComponent(petMatch[1]);
    const demoPet = PETS.find((p) => p.id === id);
    if (demoPet) {
      meta = {
        title: `${demoPet.name} ${demoPet.emoji} en Animaldex`,
        description: `${demoPet.breed} · ${demoPet.bio}`,
        image: petImage(demoPet.species, demoPet.avatarSeed, 600),
        url: `${origin}/pet/${demoPet.id}`,
      };
    } else {
      const rows = await d1Query(env, 'SELECT * FROM pets WHERE id = ? OR LOWER(username) = LOWER(?) LIMIT 1', [id, id]);
      if (rows[0]) {
        const p = rows[0];
        meta = {
          title: `${p.name} ${p.emoji || '🐾'} en Animaldex`,
          description: `${p.breed || p.species}${p.bio ? ' · ' + p.bio : ''}`,
          image: p.avatar_url || petImage('perro', 11, 600),
          url: String(p.username || '').toLowerCase().endsWith('.pet')
            ? `${origin}/${String(p.username).toLowerCase()}`
            : `${origin}/pet/${p.id}`,
        };
      }
    }
  } else if (alertMatch || adoptionPostId) {
    const id = adoptionPostId || decodeURIComponent(alertMatch[1]);
    const rows = await d1Query(
      env,
      `SELECT a.*, u.username AS username
       FROM alerts a LEFT JOIN users u ON u.id = a.user_id
       WHERE a.id = ?`,
      [id]
    );
    const hidden =
      rows[0] &&
      rows[0].expires_at != null &&
      (Number(rows[0].expires_at) <= Date.now() || rows[0].paused_at != null);
    const wrongSection = adoptionPostId && rows[0] && rows[0].type !== 'adoption';
    if (rows[0] && !hidden && !wrongSection) {
      const a = rows[0];
      const resolved = !!(a.resolved_at || a.status === 'resolved');
      const name = a.pet_name ? String(a.pet_name).trim() : '';
      const user = String(a.username || a.user_name || 'alguien').replace(/^@/, '');
      const loc = a.locality || '';
      const inLoc = loc ? ` en ${loc}` : '';
      const sex = String(a.sex || '').toLowerCase();
      const adopted = sex === 'hembra' ? 'ya fue adoptada' : sex === 'macho' ? 'ya fue adoptado' : 'ya fue adoptado/a';
      const speciesId = String(a.species || '').toLowerCase();
      const noun =
        speciesId === 'perro' ? 'perro' :
        speciesId === 'gato' ? 'gato' :
        speciesId === 'conejo' ? 'conejo' :
        speciesId === 'loro' ? 'ave' :
        speciesId === 'hámster' || speciesId === 'hamster' ? 'hámster' :
        'mascota';
      const indef = (noun === 'mascota' || noun === 'ave' ? 'una ' : 'un ') + noun;
      let title = `🚨 MASCOTA · Animaldex`;
      let description = `${a.description || ''} · 📍 ${loc}`.trim();
      if (resolved) {
        if (a.type === 'lost') {
          title = name ? `✅ ${name} ya apareció` : '✅ Ya apareció';
          description = `La alerta de ${user} fue resuelta.${name ? ` ${name} volvió a casa.` : ''}`;
        } else if (a.type === 'adoption') {
          title = name ? `💜 ${name} ${adopted}` : `💜 ${adopted}`;
          description = `Esta publicación de adopción de ${user} ya fue resuelta.`;
        } else {
          title = '💚 Esta mascota encontró a su familia';
          description = `La alerta publicada por ${user} fue resuelta.`;
        }
      } else if (a.type === 'lost') {
        title = name
          ? `🚨 Ayudá a ${user} a encontrar a ${name}`
          : `🚨 Ayudá a ${user} a encontrar a su ${noun}`;
        description = `Se perdió su ${noun}${inLoc}. Compartí esta publicación para ayudar a que vuelva a casa.`;
      } else if (a.type === 'sighting') {
        title = `👀 ${user} vio ${indef}${inLoc}`;
        description = '¿Lo reconocés? Ayudanos a encontrar a su familia compartiendo esta publicación.';
      } else if (a.type === 'found') {
        title = `🟢 ${user} encontró ${indef}${inLoc}`;
        description = 'El animal está resguardado. Compartí esta publicación para ayudar a encontrar a su familia.';
      } else if (a.type === 'adoption') {
        if (name) {
          title = `💜 ${name} está buscando una familia`;
          description = adoptionOgDescription(
            a.description,
            `${user} publicó a ${name} en adopción${inLoc}. Conocé su historia y ayudala/o a encontrar una familia.`
          );
        } else {
          title = `💜 ${user} publicó una mascota en adopción`;
          description = adoptionOgDescription(
            a.description,
            `${user} publicó una mascota en adopción${inLoc}. Conocé su historia y ayudala/o a encontrar una familia.`
          );
        }
      }
      meta = {
        title,
        description,
        image: a.image,
        url: adoptionPostId
          ? adoptionPostPublicUrl(adoptionPlace, a.id)
          : `${origin}/a/${a.id}`,
      };
    }
    if (!meta && adoptionPostId) meta = adoptionWallMeta(adoptionPlace);
  } else if (adoptionMatch) {
    meta = adoptionWallMeta(adoptionPlace);
  } else if (listingMatch) {
    const id = decodeURIComponent(listingMatch[1]);
    const rows = await d1Query(env, 'SELECT * FROM listings WHERE id = ?', [id]);
    if (rows[0]) {
      const l = rows[0];
      let images = [];
      try {
        images = JSON.parse(l.images || '[]');
      } catch {}
      const kindLabel = l.kind === 'service' ? 'Servicio' : 'Producto';
      meta = {
        title: `${l.kind === 'service' ? '🛠️' : '🛍️'} ${l.title} · Mercado Animaldex`,
        description: `${kindLabel} · 🐾 ${Number(l.price_patitas || 0).toLocaleString('es-AR')} Patitas · 📍 ${l.locality}`,
        image: images[0] || petImage('perro', 11, 600),
        url: `${origin}/m/${l.id}`,
      };
    }
  } else if (reelMatch) {
    const id = decodeURIComponent(reelMatch[1]);
    const rows = await d1Query(
      env,
      `SELECT r.caption, r.mux_playback_id, u.name AS user_name, pet.name AS pet_name
       FROM reels r
       LEFT JOIN users u ON u.id = r.user_id
       LEFT JOIN pets pet ON pet.id = r.pet_id
       WHERE r.id = ? AND r.status = 'ready' AND r.deleted_at IS NULL AND r.moderation = 'none'`,
      [id]
    );
    if (rows[0]) {
      const r = rows[0];
      const who = r.pet_name || r.user_name || 'Animaldex';
      const thumb = r.mux_playback_id
        ? `https://image.mux.com/${encodeURIComponent(r.mux_playback_id)}/thumbnail.webp?time=0.1&width=720&height=1280&fit_mode=smartcrop`
        : ANIMALDEX_OG_IMAGE;
      meta = {
        title: `${who} · Reel en Animaldex`,
        description: r.caption || `Un Reel de ${who} en Animaldex 🐾`,
        image: thumb,
        url: `${origin}/r/${id}`,
      };
    }
  } else if (postMatch) {
    const id = decodeURIComponent(postMatch[1]);
    const d = url.searchParams.get('d');
    const resolved = resolvePostMeta(id, d);
    if (resolved) {
      const query = d ? `?d=${encodeURIComponent(d)}` : '';
      meta = {
        title: `${resolved.pet.name} ${resolved.pet.emoji} en Animaldex`,
        description: resolved.caption || `Una publicación de ${resolved.pet.name} en Animaldex 🐾`,
        image: resolved.image,
        url: `${origin}/p/${id}${query}`,
      };
    } else {
      const rows = await d1Query(
        env,
        `SELECT p.*, pet.name AS pet_name, pet.emoji AS pet_emoji
         FROM posts p LEFT JOIN pets pet ON pet.id = p.pet_id WHERE p.id = ?`,
        [id]
      );
      if (rows[0]) {
        const p = rows[0];
        meta = {
          title: `${p.pet_name || 'Una mascota'} ${p.pet_emoji || '🐾'} en Animaldex`,
          description: p.caption || 'Una publicación adorable en Animaldex 🐾',
          // Posts de texto+fondo no tienen foto propia: una sola imagen OG
          // genérica (o la del catálogo si algún fondo gráfico tiene URL).
          // No se rasteriza texto+fondo por publicación.
          image: p.image || ANIMALDEX_OG_IMAGE,
          url: `${origin}/p/${p.id}`,
        };
      }
    }
  } else if (handleMatch && !reserved.has(handleMatch[1].toLowerCase())) {
    const handle = handleMatch[1].toLowerCase();
    if (/\.pet$/i.test(handle)) {
      let rows = await d1Query(env, 'SELECT * FROM pets WHERE LOWER(username) = LOWER(?) LIMIT 1', [handle]);
      if (!rows[0]) {
        try {
          const aliases = await d1Query(
            env,
            'SELECT pet_id FROM pet_username_aliases WHERE LOWER(old_username) = LOWER(?) LIMIT 1',
            [handle]
          );
          if (aliases[0] && aliases[0].pet_id) {
            rows = await d1Query(env, 'SELECT * FROM pets WHERE id = ? LIMIT 1', [aliases[0].pet_id]);
          }
        } catch (_) {}
      }
      if (rows[0]) {
        const p = rows[0];
        const publicHandle = String(p.username || handle).toLowerCase();
        meta = {
          title: `${p.name} ${p.emoji || '🐾'} en Animaldex`,
          description: `${p.breed || p.species}${p.bio ? ' · ' + p.bio : ''} · @${publicHandle}`,
          image: p.avatar_url || petImage('perro', 11, 600),
          url: `${origin}/${publicHandle}`,
        };
      }
    }
    const profiles = !meta
      ? await d1Query(env, 'SELECT * FROM profiles WHERE LOWER(username) = ? LIMIT 1', [handle])
      : [];
    if (profiles[0]) {
      const pr = profiles[0];
      const bio = String(pr.bio || '').replace(/\s+/g, ' ').trim();
      if (pr.type === 'protector' || pr.type === 'business') {
        const counts = await d1Query(
          env,
          'SELECT COUNT(*) AS n FROM pets WHERE profile_id = ? AND archived_at IS NULL',
          [pr.id]
        );
        const petsN = Number((counts[0] && counts[0].n) || 0);
        meta = {
          title: `${pr.name} | Animaldex`,
          description: `🐾 @${pr.username} · Mascotas: ${petsN}${bio ? ' · ' + bio : ''}`,
          image: pr.avatar_url || petImage('perro', 11, 600),
          url: `${origin}/${pr.username}`,
        };
      } else {
        meta = {
          title: `${pr.name} | Animaldex`,
          description: `🐾 @${pr.username}${bio ? ' · ' + bio : ''}`,
          image: pr.avatar_url || petImage('perro', 11, 600),
          url: `${origin}/${pr.username}`,
        };
      }
      } else if (!meta) {
        const users = await d1Query(env, 'SELECT * FROM users WHERE LOWER(username) = ? LIMIT 1', [handle]);
        if (users[0]) {
          const u = users[0];
          const bio = String(u.bio || '').replace(/\s+/g, ' ').trim();
          meta = {
            title: `${u.name} | Animaldex`,
            description: `🐾 @${u.username}${bio ? ' · ' + bio : ''}`,
            image: u.avatar_url || petImage('perro', 11, 600),
            url: `${origin}/${u.username}`,
          };
        } else {
          const petRows = await d1Query(env, 'SELECT * FROM pets WHERE LOWER(username) = LOWER(?) LIMIT 1', [handle]);
          if (petRows[0]) {
            const p = petRows[0];
            const publicHandle = String(p.username || handle).toLowerCase();
            meta = {
              title: `${p.name} ${p.emoji || '🐾'} en Animaldex`,
              description: `${p.breed || p.species}${p.bio ? ' · ' + p.bio : ''} · @${publicHandle}`,
              image: p.avatar_url || petImage('perro', 11, 600),
              url: publicHandle.endsWith('.pet') ? `${origin}/${publicHandle}` : `${origin}/pet/${p.id}`,
            };
          }
        }
      }
  }

  if (!meta) {
    meta = {
      title: 'Animaldex · La red social de tus mascotas 🐾',
      description: 'Comparte fotos de tus mascotas, sigue a otros peluditos y descubre perfiles adorables.',
      image: petImage('perro', 11, 600),
      url: origin,
    };
  }

  return meta;
}

const OG_PATH_RE = /^(\/p\/|\/pet\/|\/a\/|\/m\/|\/r\/|\/adopciones(\/|$))|^\/$|^\/[a-z0-9_.]{3,20}\/?$/i;

const ADOPTIONS_RESERVED = new Set([
  'p', 'pet', 'a', 'm', 'r', 'reels', 'alertas', 'mercado', 'crear', 'mascotas', 'actividad', 'perfil',
  'explorar', 'verificar', 'escanear', 'entrar', 'tienda', 'admin', 'vender', 'assets', '_expo',
  'favicon.ico', 'robots.txt', 'privacidad', 'eliminar-cuenta', 'seguridad-infantil',
  'editar-perfil', 'editar-perfil-publico', 'nueva-mascota', 'crear-alerta', 'mis-alertas',
  'mis-productos', 'mercado-favoritos', 'transfer', 'well-known', 'login', 'register', 'auth', 'adopciones',
  'og',
]);

function cleanPath(pathname) {
  return String(pathname || '').replace(/\/+$/, '') || '/';
}

/** 301 hacia el subdominio. No corre en pages.dev, así el preview conserva /adopciones. */
function adoptionsRedirectTarget(url) {
  const host = url.hostname.toLowerCase();
  const path = cleanPath(url.pathname);
  if (
    path.startsWith('/_expo') ||
    path.startsWith('/assets') ||
    path.startsWith('/legal') ||
    path === '/favicon.ico' ||
    path.startsWith('/.well-known')
  ) {
    return null;
  }
  const onSub = host === ADOPTIONS_HOST;
  const onMain = host === 'animaldex.com' || host === 'www.animaldex.com';
  if (onSub && path === '/') return `${ADOPTIONS_ORIGIN}/${DEFAULT_ADOPTION_SLUG}${url.search}`;
  const legacy = path === '/adopciones' || path.startsWith('/adopciones/');
  if ((onSub || onMain) && legacy) {
    let rest = path.replace(/^\/adopciones/, '') || `/${DEFAULT_ADOPTION_SLUG}`;
    if (rest === '/') rest = `/${DEFAULT_ADOPTION_SLUG}`;
    return `${ADOPTIONS_ORIGIN}${rest}${url.search}`;
  }
  return null;
}

/** El OG histórico entiende /adopciones/... El subdominio muestra /saltacapital. */
function urlForOg(url) {
  if (url.hostname.toLowerCase() !== ADOPTIONS_HOST) return url;
  const path = cleanPath(url.pathname);
  if (path.startsWith('/_expo') || path.startsWith('/assets') || path === '/favicon.ico') return url;
  if (path === '/' || path === '/adopciones') {
    const next = new URL(url.toString());
    next.pathname = `/adopciones/${DEFAULT_ADOPTION_SLUG}`;
    return next;
  }
  if (path.startsWith('/adopciones/')) return url;
  const first = path.split('/').filter(Boolean)[0] || '';
  if (ADOPTIONS_RESERVED.has(first.toLowerCase())) return url;
  const next = new URL(url.toString());
  next.pathname = `/adopciones${path}`;
  return next;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const ua = request.headers.get('user-agent') || '';

    // 0) Android App Links: servir el archivo de verificación de dominio
    //    con content-type application/json (requisito de Google/Android).
    //    Debe ir antes de cualquier otra lógica (bots, assets, SPA).
    if (url.pathname === '/.well-known/assetlinks.json') {
      return new Response(ASSETLINKS_JSON, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=3600',
        },
      });
    }

    // Imagen OG del muro de Adopciones: JPEG público, sin SPA ni login.
    const ogImagePath = url.pathname.replace(/\/+$/, '') || '/';
    if (ogImagePath === ADOPTIONS_OG_PATH) {
      const imgRes = await env.ASSETS.fetch(
        new Request(new URL(ADOPTIONS_OG_PATH, url.origin).toString(), { method: 'GET' })
      );
      if (imgRes.ok) {
        return new Response(imgRes.body, {
          status: 200,
          headers: {
            'Content-Type': 'image/jpeg',
            'Cache-Control': 'public, max-age=86400',
          },
        });
      }
      return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }

    // 0.5) Política de privacidad y eliminación de cuenta: HTML público,
    //     sin login, sin SPA, sin perfil/mascota/QR. Incluye bots (Play).
    const legalAsset = legalPageAssetPath(url.pathname);
    if (legalAsset) {
      const legalRes = await env.ASSETS.fetch(
        new Request(new URL(legalAsset, url.origin).toString(), { method: 'GET' })
      );
      const htmlHeaders = {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'public, max-age=300, must-revalidate',
        'X-Robots-Tag': 'index, follow',
      };
      if (legalRes.ok) {
        return new Response(legalRes.body, { status: 200, headers: htmlHeaders });
      }
      return new Response(
        '<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"/><title>Animaldex</title></head><body><p>Página legal no disponible en este deploy.</p></body></html>',
        { status: 200, headers: htmlHeaders }
      );
    }

    // 0.8) Adopciones: el subdominio es la entrada. Las rutas viejas redirigen.
    // No se aplica en *.pages.dev para no romper un preview antes del DNS.
    const adoptionsTarget = adoptionsRedirectTarget(url);
    if (adoptionsTarget) {
      return new Response(null, {
        status: 301,
        headers: {
          Location: adoptionsTarget,
          'Cache-Control': 'public, max-age=300',
        },
      });
    }

    // 0.9) Antigua ruta /admin en Adopciones: retirada (sin SPA ni Google Analytics).
    const normalizedPath = cleanPath(url.pathname);
    const isAdoptionsSubdomain = url.hostname.toLowerCase() === ADOPTIONS_HOST;
    if (normalizedPath === '/robots.txt' && isAdoptionsSubdomain) {
      return new Response('User-agent: *\nAllow: /\nDisallow: /admin\n', {
        status: 200,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'public, max-age=3600',
        },
      });
    }
    if (isAdoptionsSubdomain && (normalizedPath === '/admin' || normalizedPath.startsWith('/admin/'))) {
      return new Response(
        `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/><meta name="robots" content="noindex, nofollow"/><title>Página no disponible · Animaldex Adopciones</title></head><body style="font-family:system-ui,-apple-system,sans-serif;padding:40px 20px;text-align:center;color:#222;"><h1 style="font-size:20px;margin-bottom:8px;">Página no disponible</h1><p style="font-size:14px;color:#666;margin-bottom:20px;">Esta ruta ya no se encuentra activa.</p><p><a href="${ADOPTIONS_ORIGIN}/${DEFAULT_ADOPTION_SLUG}" style="color:#FF6B4A;font-weight:700;text-decoration:none;">Ir a Adopciones</a></p></body></html>`,
        {
          status: 404,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'private, no-store',
            'X-Robots-Tag': 'noindex, nofollow',
          },
        }
      );
    }

    // 1) Bots de redes sociales en rutas con preview: servir OG HTML.
    // En el subdominio, /saltacapital se lee como /adopciones/saltacapital.
    const ogUrl = urlForOg(url);
    if (BOT_RE.test(ua) && OG_PATH_RE.test(ogUrl.pathname)) {
      const meta = await buildOgMeta(request, env, ogUrl);
      return new Response(ogHtml(meta), {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'public, max-age=300, s-maxage=3600',
          'Vary': 'User-Agent',
        },
      });
    }

    // 2) Usuarios normales: servir los archivos estáticos de la SPA.
    //
    // Nota: "wrangler pages deploy" respeta .gitignore al subir archivos,
    // y el proyecto ignora "node_modules/" (patrón universal) -> los assets
    // vendorizados por Metro bajo assets/node_modules/... (ej. la fuente de
    // Ionicons, íconos de @react-navigation/elements) NUNCA se suben, y
    // Cloudflare responde con el fallback de la SPA (200 + index.html)
    // *silenciosamente* en vez de un 404 -> la fuente de Ionicons nunca
    // carga -> pantalla en blanco infinita (fontsLoaded nunca pasa a true).
    // El script de deploy genera copias "espejo" de esos archivos sin la
    // palabra "node_modules" ni "@" en el path; aquí reescribimos la
    // request para pedir esa copia en vez de la ruta original problemática.
    let assetRequest = request;
    if (url.pathname.includes('node_modules') || url.pathname.includes('@')) {
      const safeUrl = new URL(url.toString());
      safeUrl.pathname = url.pathname.replace(/node_modules/g, 'vendor_modules').replace(/@/g, '_');
      assetRequest = new Request(safeUrl.toString(), request);
    }

    const assetResponse = await env.ASSETS.fetch(assetRequest);

    const adoptionPage = /^\/adopciones(\/|$)/.test(cleanPath(urlForOg(url).pathname));
    const spaHandle = (url.pathname.match(/^\/([a-z0-9_.]{3,20})\/?$/i) || [])[1];
    const spaReserved = new Set([
      'p','pet','a','m','r','reels','alertas','mercado','crear','mascotas','actividad','perfil',
      'explorar','verificar','escanear','entrar','tienda','admin','vender',
      'editar-perfil','editar-perfil-publico','user','assets','_expo','favicon.ico','robots.txt',
      'privacidad','eliminar-cuenta','seguridad-infantil','adopciones',
    ]);
    const maybeProfile = spaHandle && !spaReserved.has(spaHandle.toLowerCase()) && !adoptionPage;
    const maybePet = /^\/pet\/[^/]+\/?$/.test(url.pathname) || (spaHandle && /\.pet$/i.test(spaHandle));
    const assetType = (assetResponse.headers.get('content-type') || '').toLowerCase();
    const assetIsHtml = assetResponse.status === 404 || assetType.includes('text/html');

    // 3) /{username} y /pet/:id para humanos (o crawlers que no matchean BOT_RE):
    //    inyectar las mismas meta OG que ogHtml(), reutilizando buildOgMeta.
    if ((maybeProfile || maybePet) && assetIsHtml) {
      const meta = await buildOgMeta(request, env, url);
      const expectedPath = maybePet
        ? url.pathname.replace(/\/$/, '')
        : '/' + spaHandle.toLowerCase();
      let metaPath = '';
      try { metaPath = new URL(meta.url).pathname.replace(/\/$/, '') || '/'; } catch (_) {}
      const matched = maybePet
        ? metaPath.indexOf('/pet/') === 0 || /\.pet$/i.test(metaPath)
        : metaPath === expectedPath;
      if (meta && matched) {
        const source = assetResponse.status === 404
          ? await env.ASSETS.fetch(new Request(new URL('/index.html', url.origin).toString(), request))
          : assetResponse;
        const html = await source.text();
        const withOg = injectOgIntoSpa(html, meta);
        const finalHtml = isAdoptionsSubdomain && url.protocol === 'https:' ? injectAdoptionsGa4IntoSpa(withOg) : withOg;
        return new Response(finalHtml, {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'public, max-age=0, must-revalidate',
            'Vary': 'User-Agent',
          },
        });
      }
    }

    // 4) En adopciones.animaldex.com (HTTPS, rutas públicas de la SPA), inyectar gtag.js (GA4)
    //    exclusivamente en el subdominio de producción. Nunca en animaldex.com, pages.dev ni /admin.
    if (isAdoptionsSubdomain && url.protocol === 'https:' && !isStaticAssetPathname(url.pathname)) {
      if (assetResponse.status === 200 && assetType.includes('text/html')) {
        const html = await assetResponse.text();
        if (looksLikeSpaShell(html)) {
          return new Response(injectAdoptionsGa4IntoSpa(html), {
            status: 200,
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': assetResponse.headers.get('cache-control') || 'public, max-age=0, must-revalidate',
            },
          });
        }
        return new Response(html, { status: 200, headers: assetResponse.headers });
      }
      if (assetResponse.status === 404) {
        const fallbackHtml = await fetchSpaShellHtml(env, url.origin);
        if (looksLikeSpaShell(fallbackHtml)) {
          return new Response(injectAdoptionsGa4IntoSpa(fallbackHtml), {
            status: 200,
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'public, max-age=0, must-revalidate',
            },
          });
        }
      }
    }

    if (assetResponse.status !== 404) return assetResponse;

    const indexUrl = new URL('/index.html', url.origin);
    return env.ASSETS.fetch(new Request(indexUrl.toString(), request));
  },
};

function injectOgIntoSpa(html, meta) {
  const tags = `
  <title>${esc(meta.title)}</title>
  <meta name="description" content="${esc(meta.description)}" />
  <meta property="og:site_name" content="Animaldex" />
  <meta property="og:type" content="article" />
  <meta property="og:title" content="${esc(meta.title)}" />
  <meta property="og:description" content="${esc(meta.description)}" />
  <meta property="og:image" content="${esc(meta.image)}" />
  <meta property="og:image:width" content="600" />
  <meta property="og:image:height" content="600" />
  <meta property="og:url" content="${esc(meta.url)}" />
  <link rel="canonical" href="${esc(meta.url)}" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${esc(meta.title)}" />
  <meta name="twitter:description" content="${esc(meta.description)}" />
  <meta name="twitter:image" content="${esc(meta.image)}" />
`;
  let out = html.replace(/<title>[\s\S]*?<\/title>/i, '');
  if (out.includes('</head>')) return out.replace('</head>', tags + '</head>');
  return tags + out;
}
