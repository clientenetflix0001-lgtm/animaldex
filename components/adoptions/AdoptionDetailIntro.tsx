// Bloque compacto del detalle web, entre el encabezado y la foto.
// No calcula el tiempo, no inventa sexo o porte y no muestra un contacto que no abre.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { View, Text, Pressable, StyleSheet, Linking } from 'react-native';
import Ionicons from '../AppIcon';
import { db, type ApiAlert } from '../../lib/db';
import { adoptionDetailWaitPhrase } from '../../lib/adoptionLifecycle';
import { resolveAdoptionOpenAction, type AdoptionOpenAction } from '../../lib/adoptionContact';
import { alertShareUrl } from '../../lib/share';
import { useAppTheme, type ThemeColors } from '../../lib/theme';
import { adoptionAnalyticsSpecies, trackAdoptionInfoClick } from '../../lib/adoptionsAnalytics';

const WAIT_BLUE = { light: '#0866FF', dark: '#71A9FF' };
const INFO_GREEN = { light: '#12753A', dark: '#3DDC84' };
const INFO_GREEN_BG = { light: '#E5F6EA', dark: '#13281C' };
const CHIP_BG = { light: '#F2F2F2', dark: '#2A2A2C' };

function sexLabel(sex: string | null | undefined): string | null {
  const value = String(sex || '').trim().toLowerCase();
  if (value === 'macho') return 'Macho';
  if (value === 'hembra') return 'Hembra';
  return null;
}

export function adoptionDetailSizeLabel(alert: {
  type?: string | null;
  species?: string | null;
  mediaKind?: 'photo' | 'flyer' | null;
  speciesConfirmed?: boolean | null;
  adoptionSize?: 'small' | 'medium' | 'large' | null;
}): string | null {
  if (alert.type !== 'adoption') return null;
  if (alert.mediaKind === 'flyer' && alert.speciesConfirmed !== true) return null;
  if (String(alert.species || '').trim().toLowerCase() !== 'perro') return null;
  if (alert.adoptionSize === 'small') return 'Porte pequeño';
  if (alert.adoptionSize === 'medium') return 'Porte mediano';
  if (alert.adoptionSize === 'large') return 'Porte grande';
  return null;
}

export function AdoptionDetailIntro({
  alert,
  city,
  titleInset = 0,
}: {
  alert: ApiAlert;
  city: string;
  titleInset?: number;
}) {
  const { colors, scheme } = useAppTheme();
  const dark = scheme === 'dark';
  const styles = useMemo(() => makeStyles(colors, dark), [colors, dark]);
  const greenIcon = dark ? INFO_GREEN.dark : INFO_GREEN.light;
  const wait = adoptionDetailWaitPhrase(alert.activeSearchLabel);
  const sex = sexLabel(alert.sex);
  const size = adoptionDetailSizeLabel(alert);
  const actionRef = useRef<Extract<AdoptionOpenAction, { kind: 'whatsapp' | 'tel' }> | null>(null);
  const [channel, setChannel] = useState<'whatsapp' | 'tel' | null>(null);
  const opening = useRef(false);

  useEffect(() => {
    let cancelled = false;
    actionRef.current = null;
    setChannel(null);
    db.alertAdoptionContact(alert.id)
      .then((res) => {
        if (cancelled) return;
        const action = resolveAdoptionOpenAction({
          expectedShelterProfileId: res.shelterProfileId || alert.authorProfileId,
          shelterProfileId: res.shelterProfileId,
          whatsapp: res.adoptionWhatsapp,
          phone: res.adoptionPhone,
          petName: res.petName || alert.petName || 'esta mascota',
          inquiryUrl: alertShareUrl(alert.id),
        });
        if (action.kind === 'none') return;
        actionRef.current = action;
        setChannel(action.kind);
      })
      .catch(() => {
        if (!cancelled) {
          actionRef.current = null;
          setChannel(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [alert.id, alert.authorProfileId, alert.petName]);

  const askInfo = () => {
    const action = actionRef.current;
    if (!action || opening.current) return;
    opening.current = true;
    const contactChannel = action.kind === 'whatsapp' ? 'whatsapp' : 'phone';
    trackAdoptionInfoClick({
      adoptionId: alert.id,
      species: adoptionAnalyticsSpecies(alert),
      city,
      mediaKind: alert.mediaKind,
      contactChannel,
    });
    Linking.openURL(action.url)
      .catch(() => {
        if (typeof window !== 'undefined' && typeof window.alert === 'function') {
          window.alert('No se pudo abrir el contacto. Probá de nuevo más tarde.');
        }
      })
      .finally(() => {
        opening.current = false;
      });
  };

  const showRow = !!(sex || size || channel);

  return (
    <View style={styles.block}>
      <View style={[styles.titleRow, { paddingLeft: titleInset }]}>
        <Text style={styles.title}>¿Me das un hogar?</Text>
        {wait ? <Text style={styles.wait}>{wait}</Text> : null}
      </View>
      {showRow ? (
        <View style={styles.metaRow}>
          {sex ? (
            <View style={styles.chip}>
              <Text style={styles.chipText}>{sex}</Text>
            </View>
          ) : null}
          {size ? (
            <View style={styles.chip}>
              <Text style={styles.chipText}>{size}</Text>
            </View>
          ) : null}
          {channel ? (
            <Pressable
              onPress={askInfo}
              style={styles.infoBtn}
              hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
              accessibilityRole="button"
              accessibilityLabel="Pedir más información"
            >
              <Ionicons
                name={channel === 'whatsapp' ? 'logo-whatsapp' : 'call-outline'}
                size={18}
                color={greenIcon}
              />
              <Text style={styles.infoText}>Pedir más info.</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function makeStyles(colors: ThemeColors, dark: boolean) {
  const green = dark ? INFO_GREEN.dark : INFO_GREEN.light;
  return StyleSheet.create({
    block: {
      paddingTop: 0,
      paddingBottom: 2,
    },
    titleRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      columnGap: 6,
      rowGap: 0,
      paddingRight: 12,
    },
    title: {
      color: dark ? colors.text : '#000000',
      fontSize: 17,
      lineHeight: 22,
      fontWeight: '600',
      flexShrink: 0,
    },
    wait: {
      color: dark ? WAIT_BLUE.dark : WAIT_BLUE.light,
      fontSize: 14,
      lineHeight: 20,
      fontWeight: '400',
      flexShrink: 0,
    },
    metaRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      columnGap: 6,
      rowGap: 4,
      marginTop: 6,
      paddingHorizontal: 12,
    },
    chip: {
      backgroundColor: dark ? CHIP_BG.dark : CHIP_BG.light,
      borderRadius: 999,
      paddingHorizontal: 8,
      paddingVertical: 2,
    },
    chipText: {
      color: dark ? colors.text : '#000000',
      fontSize: 13,
      lineHeight: 16,
      fontWeight: '400',
    },
    infoBtn: {
      marginLeft: 'auto',
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      height: 32,
      backgroundColor: dark ? INFO_GREEN_BG.dark : INFO_GREEN_BG.light,
      borderRadius: 999,
      paddingHorizontal: 14,
    },
    infoText: {
      color: green,
      fontSize: 15,
      lineHeight: 18,
      fontWeight: '600',
    },
  });
}
