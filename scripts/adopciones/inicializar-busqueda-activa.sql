-- Animaldex Adopciones — inicialización idempotente del contador.
-- NO es una migración de esquema. NO ejecutar wrangler d1 migrations apply.
--
-- Se ejecuta dos veces en el despliegue autorizado:
-- 1) dentro de migrations/023_adoption_active_search.sql, junto con los ALTER;
-- 2) otra vez, DESPUÉS de desplegar el Worker nuevo, para cubrir publicaciones
--    activas creadas en ese intervalo.
--
-- No reinicia filas que ya tengan adoption_active_ms o adoption_active_since.
-- No modifica vencidas, pausadas ni alertas ajenas a Adopciones web.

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
