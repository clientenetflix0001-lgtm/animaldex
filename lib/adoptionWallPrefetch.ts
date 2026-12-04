// La primera pantalla del catálogo pide el muro en cuanto evalúa el bundle,
// en paralelo con las fuentes y la sesión. Solo en el listado público del
// subdominio. Una página de detalle no dispara esta consulta.
import { Platform } from 'react-native';
import { db, type ApiAlert } from './db';
import { isAdoptionsHost, stripAdoptionsPrefix } from './adoptionsHost';
import { adoptionLocalityBySlug } from './adoptionLocalities';

const PAGE = 12;
const MAX_AGE_MS = 20000;

export type AdoptionWallPage = { alerts: ApiAlert[]; hasMore: boolean };

type Slot = {
  city: string;
  at: number;
  promise: Promise<AdoptionWallPage>;
};

let slot: Slot | null = null;

export function catalogCitySlugFromLocation(): string | null {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return null;
  if (!isAdoptionsHost(window.location.hostname)) return null;
  const path = stripAdoptionsPrefix(window.location.pathname);
  const parts = path.split('/').filter(Boolean);
  if (parts.length !== 1) return null;
  return adoptionLocalityBySlug(parts[0])?.slug ?? null;
}

export function prefetchAdoptionWall(city: string): Promise<AdoptionWallPage> {
  if (slot && slot.city === city && Date.now() - slot.at < MAX_AGE_MS) return slot.promise;
  const promise = db.adoptionWall(city, undefined, PAGE);
  slot = { city, at: Date.now(), promise };
  promise.catch(() => {
    if (slot?.promise === promise) slot = null;
  });
  return promise;
}

/** La usa el muro una sola vez. Un regreso o un refresco piden datos nuevos. */
export function takeAdoptionWallPrefetch(city: string): Promise<AdoptionWallPage> | null {
  if (!slot || slot.city !== city || Date.now() - slot.at > MAX_AGE_MS) {
    if (slot && Date.now() - slot.at > MAX_AGE_MS) slot = null;
    return null;
  }
  const promise = slot.promise;
  slot = null;
  return promise;
}

export function startCatalogWallPrefetch(): void {
  const city = catalogCitySlugFromLocation();
  if (!city) return;
  prefetchAdoptionWall(city);
}
