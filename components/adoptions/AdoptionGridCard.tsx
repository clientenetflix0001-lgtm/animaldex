// Celda del muro. La foto llena un cuadro 4:5. El detalle muestra el original.
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { View, Text, Pressable, StyleSheet, Platform } from 'react-native';
import { Image } from 'expo-image';
import Ionicons from '../AppIcon';
import { ApiAlert } from '../../lib/db';
import { shareAlert } from '../../lib/share';
import { convertImage, large, thumb, userFallbackAvatar } from '../../lib/images';
import { formatCount } from '../../lib/data';
import { useAppTheme, type ThemeColors } from '../../lib/theme';
import {
  holdAdoptionImage,
  prefersReducedMotion,
  rememberAdoptionThumb,
  stageAdoptionPreview,
  type FlightRect,
} from './adoptionImageFlight';
interface Props {
  alert: ApiAlert;
  onToggleLike: (alertId: string) => void;
  onOpen: (alert: ApiAlert) => void;
  shareUrl: string;
  photoIndex: number;
  loadPhoto: boolean;
  photoPriority: 'low' | 'normal' | 'high';
  /** Las demás tarjetas esperan a que la primera foto termine o falle. */
  releaseAvatars?: boolean;
  onPhotoSettled?: () => void;
}

function gridTitle(alert: ApiAlert): string {
  const text = String(alert.description || '').replace(/\s+/g, ' ').trim();
  if (text) return text;
  const name = String(alert.petName || '').trim();
  if (name) return name;
  return 'Mascota en adopción';
}

function AdoptionGridCardInner({
  alert,
  onToggleLike,
  onOpen,
  shareUrl,
  photoIndex,
  loadPhoto,
  photoPriority,
  releaseAvatars = false,
  onPhotoSettled,
}: Props) {
  const { colors, scheme } = useAppTheme();
  const styles = useMemo(() => makeStyles(colors, scheme === 'dark'), [colors, scheme]);
  const imageRef = useRef<View>(null);
  const cellRef = useRef<View>(null);
  const retryGuard = useRef(false);
  const [sharing, setSharing] = useState(false);
  const [near, setNear] = useState(false);
  const [photoFailed, setPhotoFailed] = useState(false);
  const [photoAttempt, setPhotoAttempt] = useState(0);
  const [heroReady, setHeroReady] = useState(photoIndex !== 0 || !alert.image);
  const avatar = alert.userAvatar ?? userFallbackAvatar(alert.username ?? 'usuario');
  const photo = convertImage(alert.image, 720, 74, 'cover');
  const title = gridTitle(alert);
  const activeSearchLabel = alert.activeSearchLabel ? alert.activeSearchLabel.trim() : '';

  const allowImage = loadPhoto || near;

  useEffect(() => {
    if (photoIndex === 0 && heroReady) onPhotoSettled?.();
  }, [photoIndex, heroReady, onPhotoSettled]);

  useEffect(() => {
    if (loadPhoto || Platform.OS !== 'web') return;
    const node = cellRef.current as unknown as Element | null;
    if (!node || node.nodeType !== 1 || typeof IntersectionObserver === 'undefined') return;
    const margin = Math.round((window.innerHeight || 800) * 0.5);
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      { rootMargin: `${margin}px 0px`, threshold: 0.01 }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [loadPhoto]);

  const share = useCallback(async () => {
    if (sharing) return;
    setSharing(true);
    try {
      await shareAlert(alert, shareUrl);
    } finally {
      setSharing(false);
    }
  }, [alert, shareUrl, sharing]);

  const open = useCallback(() => {
    if (retryGuard.current) return;
    const go = (rect?: FlightRect) => {
      stageAdoptionPreview(alert);
      if (rect) {
        rememberAdoptionThumb(alert.id, rect);
        if (!prefersReducedMotion() && typeof window !== 'undefined') {
          holdAdoptionImage({
            thumbUri: photo,
            fullUri: large(alert.image),
            from: rect,
          });
        }
      }
      onOpen(alert);
    };
    const node = imageRef.current;
    if (!node) {
      go();
      return;
    }
    node.measureInWindow((x, y, width, height) => {
      if (width > 8 && height > 8) go({ x, y, width, height });
      else go();
    });
  }, [alert, onOpen, photo]);

  const showAvatar = allowImage && (photoIndex === 0 ? heroReady : releaseAvatars);

  return (
    <View ref={cellRef} style={styles.cell}>
      <Pressable onPress={open} accessibilityRole="link" accessibilityLabel="Abrir publicación">
        <View ref={imageRef} collapsable={false} style={styles.photoFrame}>
          {photoFailed ? (
            <Pressable
              style={[styles.photo, styles.photoHold]}
              onPress={() => {
                retryGuard.current = true;
                setPhotoFailed(false);
                setPhotoAttempt((attempt) => attempt + 1);
                setTimeout(() => {
                  retryGuard.current = false;
                }, 0);
              }}
              accessibilityRole="button"
              accessibilityLabel="Reintentar fotografía"
            >
              <Text style={styles.retry}>Reintentar</Text>
            </Pressable>
          ) : allowImage ? (
            <Image
              source={{ uri: photo }}
              style={styles.photo}
              contentFit="cover"
              priority={photoPriority}
              loading="eager"
              cachePolicy="memory-disk"
              recyclingKey={`${alert.id}:${photoAttempt}`}
              transition={photoIndex === 0 ? 0 : 80}
              accessibilityLabel={alert.petName || 'Mascota en adopción'}
              onLoad={() => {
                if (photoIndex === 0) setHeroReady(true);
              }}
              onLoadEnd={() => {
                if (photoIndex === 0) setHeroReady(true);
              }}
              onError={() => {
                setPhotoFailed(true);
                if (photoIndex === 0) setHeroReady(true);
              }}
            />
          ) : (
            <View style={styles.photo} />
          )}
        </View>
        <Text style={styles.title} numberOfLines={2}>
          {title}
        </Text>
        {activeSearchLabel ? <Text style={styles.activeSearch}>{activeSearchLabel}</Text> : null}
      </Pressable>
      <View style={styles.meta}>
        <Pressable style={styles.author} onPress={open} accessibilityRole="link">
          {showAvatar ? (
            <Image
              source={{ uri: thumb(avatar, 64) }}
              style={styles.avatar}
              cachePolicy="memory-disk"
              loading="lazy"
              recyclingKey={`${alert.id}:avatar`}
            />
          ) : (
            <View style={styles.avatar} />
          )}
          <Text style={styles.name} numberOfLines={1}>
            {alert.username || 'usuario'}
          </Text>
        </Pressable>
        <Pressable
          onPress={() => onToggleLike(alert.id)}
          style={styles.iconBtn}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel="Me gusta"
        >
          <Ionicons
            name={alert.isLiked ? 'heart' : 'heart-outline'}
            size={16}
            color={alert.isLiked ? colors.heart : colors.textMuted}
          />
          <Text style={styles.count}>{formatCount(alert.likeCount)}</Text>
        </Pressable>
        <Pressable
          onPress={open}
          style={styles.iconBtn}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel="Comentarios"
        >
          <Ionicons name="chatbubble-outline" size={15} color={colors.textMuted} />
          <Text style={styles.count}>{formatCount(alert.commentCount)}</Text>
        </Pressable>
        <Pressable
          onPress={share}
          disabled={sharing}
          style={styles.iconBtn}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel="Difundir"
        >
          <Ionicons name="arrow-redo-outline" size={15} color={colors.textMuted} />
        </Pressable>
      </View>
    </View>
  );
}

export const AdoptionGridCard = memo(AdoptionGridCardInner);

function makeStyles(colors: ThemeColors, dark: boolean) {
  const page = dark ? colors.bg : '#FFFFFF';
  return StyleSheet.create({
    cell: { flex: 1, backgroundColor: page, minWidth: 0 },
    photoFrame: { borderRadius: 10, overflow: 'hidden' },
    photo: {
      width: '100%',
      aspectRatio: 4 / 5,
      borderRadius: 10,
      backgroundColor: dark ? colors.surface : '#F2F2F2',
    },
    photoHold: { alignItems: 'center', justifyContent: 'center' },
    retry: { color: colors.textMuted, fontSize: 13, fontWeight: '600' },
    title: {
      color: colors.text,
      fontWeight: '700',
      fontSize: 14,
      lineHeight: 18,
      paddingHorizontal: 6,
      paddingTop: 6,
    },
    activeSearch: {
      color: dark ? '#71A9FF' : '#0866FF',
      fontWeight: '700',
      fontSize: 12,
      lineHeight: 16,
      textAlign: 'left',
      paddingHorizontal: 6,
      paddingTop: 1,
    },
    meta: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: 4,
      paddingBottom: 8,
      paddingTop: 2,
      gap: 2,
    },
    author: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 5, minWidth: 0, minHeight: 32 },
    avatar: { width: 18, height: 18, borderRadius: 9, backgroundColor: colors.border },
    name: { flex: 1, fontSize: 13, fontWeight: '400', color: colors.textMuted },
    iconBtn: {
      minWidth: 28,
      minHeight: 32,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 2,
      paddingHorizontal: 2,
    },
    count: { fontSize: 12, fontWeight: '500', color: colors.textMuted },
  });
}
