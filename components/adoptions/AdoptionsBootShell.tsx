// Estructura del catálogo mientras llegan las fuentes, la sesión o el muro.
// No inventa publicaciones. Reserva el alto 4:5 de las fotos.
import React, { useMemo } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { Image } from 'expo-image';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useAppTheme, type ThemeColors, radius } from '../../lib/theme';
import { ADOPTION_SPECIES_FILTERS } from '../../lib/adoptionSpeciesFilter';
import { adoptionLocalityBySlug, DEFAULT_ADOPTION_SLUG } from '../../lib/adoptionLocalities';
import { catalogCitySlugFromLocation } from '../../lib/adoptionWallPrefetch';

const LOGO = require('../../assets/images/animaldex-logo-mark.png');

function tone(dark: boolean, surface: string): string {
  return dark ? surface : '#F2F2F2';
}

export function AdoptionWallSkeleton({ dark, surface }: { dark: boolean; surface: string }) {
  const bg = tone(dark, surface);
  return (
    <View accessibilityLabel="Cargando publicaciones">
      {[0, 1].map((row) => (
        <View key={row} style={styles.row}>
          {[0, 1].map((col) => (
            <View key={col} style={styles.cell}>
              <View style={[styles.photo, { backgroundColor: bg }]} />
              <View style={[styles.line, { backgroundColor: bg }]} />
              <View style={[styles.lineShort, { backgroundColor: bg }]} />
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}

export function AdoptionsBootShell() {
  const { colors, scheme } = useAppTheme();
  const dark = scheme === 'dark';
  const page = dark ? colors.bg : '#FFFFFF';
  const styles = useMemo(() => makeStyles(colors, dark), [colors, dark]);
  const slug = catalogCitySlugFromLocation() || DEFAULT_ADOPTION_SLUG;
  const locality = adoptionLocalityBySlug(slug)?.locality || 'Salta Capital';

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: page }]} edges={['top', 'bottom']}>
      <View style={styles.header}>
        <View style={styles.between}>
          <View style={styles.brand}>
            <Image source={LOGO} style={styles.mark} contentFit="contain" accessibilityLabel="Animaldex" />
            <Text style={styles.word}>nimaldex</Text>
          </View>
          <Text style={styles.place} numberOfLines={1}>
            {locality}
          </Text>
        </View>
        <View style={styles.actions}>
          <Text style={styles.publish} numberOfLines={1}>
            + Publicar una adopción
          </Text>
          <Text style={styles.mine}>Mis publicaciones</Text>
        </View>
        <View style={styles.filters}>
          {ADOPTION_SPECIES_FILTERS.map((item) => {
            const selected = item.id === 'all';
            return (
              <View key={item.id} style={[styles.chip, selected && styles.chipOn]}>
                <Text style={[styles.chipText, selected && styles.chipTextOn]} numberOfLines={1}>
                  {item.label}
                </Text>
              </View>
            );
          })}
        </View>
      </View>
      <View style={styles.grid}>
        <AdoptionWallSkeleton dark={dark} surface={colors.surface} />
      </View>
    </SafeAreaView>
  );
}

function makeStyles(colors: ThemeColors, dark: boolean) {
  return StyleSheet.create({
    safe: { flex: 1 },
    header: { paddingHorizontal: 12, paddingTop: 4, paddingBottom: 6 },
    between: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      minHeight: 32,
      gap: 8,
    },
    brand: { flexDirection: 'row', alignItems: 'center', flexShrink: 1 },
    mark: { width: 22, height: 22 },
    word: { fontSize: 20, fontWeight: '900', color: dark ? '#FFFFFF' : '#000000', letterSpacing: -0.5 },
    place: { fontWeight: '700', fontSize: 14, color: colors.text, flexShrink: 1, maxWidth: '48%' },
    actions: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      minHeight: 32,
      paddingTop: 8,
      paddingBottom: 8,
    },
    publish: { color: colors.primary, fontWeight: '700', fontSize: 14 },
    mine: { color: colors.text, fontWeight: '500', fontSize: 14 },
    filters: { flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 2 },
    chip: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.full,
      paddingVertical: 6,
      paddingHorizontal: 4,
    },
    chipOn: { backgroundColor: colors.primary },
    chipText: { fontSize: 13, fontWeight: '700', color: colors.text },
    chipTextOn: { color: '#fff' },
    grid: { paddingHorizontal: 4 },
  });
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', gap: 6, marginBottom: 2 },
  cell: { flex: 1, minWidth: 0 },
  photo: { width: '100%', aspectRatio: 4 / 5, borderRadius: 10 },
  line: { height: 14, width: '78%', marginTop: 8, marginHorizontal: 6, borderRadius: 4 },
  lineShort: { height: 12, width: '46%', marginTop: 6, marginHorizontal: 6, borderRadius: 4 },
});
