-- Porte opcional de una publicación de adopción. Solo se guarda para perros.
-- No asigna valores a filas existentes y no toca el contador de búsqueda activa.
ALTER TABLE alerts ADD COLUMN adoption_size TEXT;
