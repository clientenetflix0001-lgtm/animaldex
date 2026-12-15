// ============================================================
// Animaldex Adopciones web — vigencia y pausa.
// ============================================================
// Puro: lo comparten el Worker y la app web.
//
// Solo aplica a alertas de adopción creadas desde la sección web
// (`expires_at` con valor). Las alertas existentes tienen `expires_at` NULL
// y conservan su comportamiento actual.
// ============================================================

export const DAY_MS = 24 * 60 * 60 * 1000;

/** Ciclo de una publicación nueva de la sección web. El dueño puede renovarla. */
export const ADOPTION_CYCLE_MS = 7 * DAY_MS;

/** Denuncias de usuarios distintos que ocultan una publicación del muro. */
export const ADOPTION_REPORT_HIDE_THRESHOLD = 3;

/**
 * Imágenes de Cloudflare procesadas por pasada. El cron de 5 minutos hace
 * como mucho dos pasadas (10 borrados) y el diario una, para no sumar carga
 * a las notificaciones.
 */
export const IMAGE_DELETE_BATCH_SIZE = 5;

/** Pasadas de la cola dentro de una misma ejecución. Nunca más de dos. */
export const IMAGE_DELETE_MAX_PASSES = 2;

/** Intentos automáticos por imagen. Después queda en estado `error`, con la referencia intacta. */
export const IMAGE_DELETE_MAX_ATTEMPTS = 8;

/**
 * Reserva de una tarea ya tomada. Otro cron no la vuelve a tomar hasta que
 * pase este plazo, o hasta que esta ejecución le ponga la próxima espera.
 */
export const IMAGE_DELETE_LEASE_MS = 10 * 60 * 1000;

/** Espera antes de reintentar, según el número de intento (1 = el primero que falló). */
const IMAGE_DELETE_BACKOFF_MS = [
  5 * 60 * 1000,
  15 * 60 * 1000,
  60 * 60 * 1000,
  4 * 60 * 60 * 1000,
  12 * 60 * 60 * 1000,
  24 * 60 * 60 * 1000,
  48 * 60 * 60 * 1000,
];

export function imageDeleteBackoffMs(attempts: number): number {
  const i = Math.min(Math.max(Math.floor(attempts) || 1, 1), IMAGE_DELETE_BACKOFF_MS.length) - 1;
  return IMAGE_DELETE_BACKOFF_MS[i];
}

export type AdoptionMediaKind = 'photo' | 'flyer';

export function parseAdoptionMediaKind(raw: unknown): AdoptionMediaKind | null {
  return raw === 'photo' || raw === 'flyer' ? raw : null;
}

export type AdoptionPostState = 'active' | 'paused' | 'expired' | 'resolved';

export type AdoptionLifecycleFields = {
  status?: string | null;
  resolvedAt?: number | null;
  expiresAt?: number | null;
  pausedAt?: number | null;
};

export function adoptionPostState(a: AdoptionLifecycleFields, now: number): AdoptionPostState {
  if (a.resolvedAt || (a.status && a.status !== 'active')) return 'resolved';
  if (a.expiresAt != null && a.expiresAt <= now) return 'expired';
  if (a.pausedAt != null) return 'paused';
  return 'active';
}

export function adoptionRemainingMs(a: AdoptionLifecycleFields, now: number): number | null {
  if (a.expiresAt == null) return null;
  return Math.max(0, a.expiresAt - now);
}

/**
 * "Quedan 7 días" / "Quedan 6 días" / "Queda 1 día" / "Quedan 5 h" / "Vencida".
 * El día en curso cuenta: un ciclo de 7 días que acaba de empezar sigue
 * diciendo 7 aunque el reloj del cliente ya haya restado unos segundos.
 * A los 6 días exactos pasa a 6, y así. No cambia la fecha de vencimiento.
 */
export function adoptionRemainingLabel(a: AdoptionLifecycleFields, now: number): string {
  const ms = adoptionRemainingMs(a, now);
  if (ms == null) return 'Sin vencimiento';
  if (ms <= 0) return 'Vencida';
  if (ms < DAY_MS) {
    const hours = Math.max(1, Math.floor(ms / (60 * 60 * 1000)));
    return hours === 1 ? 'Queda 1 hora' : `Quedan ${hours} horas`;
  }
  const cycleDays = ADOPTION_CYCLE_MS / DAY_MS;
  const days = Math.min(cycleDays, Math.ceil(ms / DAY_MS));
  return days === 1 ? 'Queda 1 día' : `Quedan ${days} días`;
}

export function adoptionStateLabel(state: AdoptionPostState): string {
  if (state === 'active') return 'Activa';
  if (state === 'paused') return 'Pausada';
  if (state === 'expired') return 'Vencida';
  return 'Finalizada';
}

/** Renovar cuando terminó el ciclo. Las filas antiguas (sin expires_at) no entran. */
export function canRenewAdoptionPost(a: AdoptionLifecycleFields, now: number): boolean {
  if (a.expiresAt == null) return false;
  return adoptionPostState(a, now) === 'expired';
}

export function canResumeAdoptionPost(a: AdoptionLifecycleFields, now: number): boolean {
  return adoptionPostState(a, now) === 'paused';
}

export function canPauseAdoptionPost(a: AdoptionLifecycleFields, now: number): boolean {
  return adoptionPostState(a, now) === 'active' && a.expiresAt != null;
}

export type AdoptionActiveSearchInput = {
  type?: string | null;
  status?: string | null;
  mediaKind?: string | null;
  expiresAt?: number | null;
  pausedAt?: number | null;
  resolvedAt?: number | null;
  adoptionActiveMs?: number | null;
  adoptionActiveSince?: number | null;
};

function finiteMs(raw: unknown): number | null {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * Etiqueta de tiempo de búsqueda activa para publicaciones web (foto o flyer).
 * Una futura adopción exitosa congela el total dejando `adoption_active_since`
 * en NULL y guardando el total cerrado en `adoption_active_ms`, en la misma
 * escritura que registre ese hecho.
 */
export function adoptionActiveSearchLabel(input: AdoptionActiveSearchInput, now: number): string | null {
  if (!input) return null;
  if (input.type != null && input.type !== 'adoption') return null;
  if (!parseAdoptionMediaKind(input.mediaKind)) return null;

  const currentNow = finiteMs(now);
  if (currentNow == null) return null;

  const rawPrior = finiteMs(input.adoptionActiveMs);
  const since = finiteMs(input.adoptionActiveSince);
  if (rawPrior == null && since == null) return null;

  const prior = rawPrior != null ? Math.max(0, rawPrior) : 0;
  const expiresAt = finiteMs(input.expiresAt);
  const pausedAt = finiteMs(input.pausedAt);
  const resolvedAt = finiteMs(input.resolvedAt);
  const statusIsActive = input.status == null || input.status === '' || input.status === 'active';

  let openMs = 0;
  if (since != null && (statusIsActive || resolvedAt != null)) {
    let end = currentNow;
    if (expiresAt != null && expiresAt < end) end = expiresAt;
    if (pausedAt != null && pausedAt < end) end = pausedAt;
    if (resolvedAt != null && resolvedAt < end) end = resolvedAt;
    openMs = Math.max(0, end - since);
  }

  const total = prior + openMs;
  if (!Number.isFinite(total) || total < 0) return null;

  if (total < DAY_MS) {
    return 'Buscando un hogar';
  }

  const days = Math.floor(total / DAY_MS);
  return days === 1 ? '1 día esperando un hogar' : `${days} días esperando un hogar`;
}

/**
 * Frase del detalle a partir de la etiqueta que ya calculó el backend.
 * No vuelve a medir el tiempo ni usa la fecha de publicación.
 * El muro sigue mostrando `adoptionActiveSearchLabel` tal cual.
 */
export function adoptionDetailWaitPhrase(activeSearchLabel: string | null | undefined): string | null {
  const label = String(activeSearchLabel || '').trim();
  if (label === 'Buscando un hogar') return 'Estoy buscando un hogar.';
  if (label === '1 día esperando un hogar') return 'Llevo esperando 1 día.';
  const many = /^(\d+) días esperando un hogar$/.exec(label);
  if (!many) return null;
  const days = Number(many[1]);
  if (!Number.isInteger(days) || days < 2) return null;
  return `Llevo esperando ${days} días.`;
}
