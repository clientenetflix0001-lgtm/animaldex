-- Animaldex — Adopciones: tiempo de búsqueda activa
-- PREPARADA. NO ejecutar contra D1 remoto sin autorización.
-- Aditiva. No modifica columnas, tablas ni datos previos, salvo la
-- inicialización conservadora de abajo (solo filas web activas y visibles).
-- El Worker ya publicado no referencia estas columnas: puede seguir
-- insertando y actualizando mientras tanto.
-- Después de desplegar el Worker nuevo, volver a ejecutar únicamente
-- scripts/adopciones/inicializar-busqueda-activa.sql (sin repetir los ALTER)
-- para cubrir publicaciones activas creadas en ese intervalo.

ALTER TABLE alerts ADD COLUMN adoption_active_ms INTEGER;
ALTER TABLE alerts ADD COLUMN adoption_active_since INTEGER;

-- Publicaciones web activas y visibles en el momento de aplicar esto:
-- el contador empieza acá, en cero. No hay historial fiable de pausas
-- ni de huecos entre vencimiento y renovación (renewed_at, expires_at
-- y paused_at se pisan). No se inventa antigüedad desde created_at.
-- Idempotente: no vuelve a tocar filas que ya tengan estos campos.
UPDATE alerts
SET adoption_active_ms = 0,
    adoption_active_since = (unixepoch() * 1000)
WHERE type = 'adoption'
  AND media_kind IN ('photo', 'flyer')
  AND (status IS NULL OR status = 'active')
  AND resolved_at IS NULL
  AND paused_at IS NULL
  AND expires_at IS NOT NULL
  AND expires_at > (unixepoch() * 1000)
  AND adoption_active_ms IS NULL
  AND adoption_active_since IS NULL;
