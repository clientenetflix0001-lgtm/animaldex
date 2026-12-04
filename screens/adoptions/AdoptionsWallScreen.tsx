// ============================================================
// Animaldex Adopciones — muro público por localidad (solo web).
// /adopciones/:city en animaldex.com y /:city en el subdominio.
// ============================================================
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { View, Text, StyleSheet, FlatList, Pressable, ActivityIndicator, Modal, Platform } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useNavigation, useRoute, RouteProp } from '@react-navigation/native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { currentSessionEpoch, db, loadToken, sessionEpochCurrent, type ApiAlert } from '../../lib/db';
import { useStore } from '../../lib/store';
import { useGuestAccess } from '../../lib/guestAccess';
import { useAppTheme, type ThemeColors, spacing } from '../../lib/theme';
import { RootStackParamList } from '../../lib/types';
import { adoptionLocalityBySlug, DEFAULT_ADOPTION_SLUG } from '../../lib/adoptionLocalities';
import {
  matchesAdoptionSpeciesFilter,
  type AdoptionSpeciesFilter,
} from '../../lib/adoptionSpeciesFilter';
import { adoptionPostShareUrl } from '../../components/adoptions/useAdoptionPostActions';
import { consumeAdoptionWallRefresh } from '../../lib/adoptionWallRefresh';
import { takeAdoptionWallPrefetch } from '../../lib/adoptionWallPrefetch';
import { AdoptionAccountPrompt } from '../../components/adoptions/AdoptionAccountPrompt';
import { AdoptionsHeader } from '../../components/adoptions/AdoptionsHeader';
import { AdoptionGridCard } from '../../components/adoptions/AdoptionGridCard';
import { AdoptionWallSkeleton } from '../../components/adoptions/AdoptionsBootShell';

type Rt = RouteProp<RootStackParamList, 'AdoptionsWall'>;
type Nav = NativeStackNavigationProp<RootStackParamList>;

const PAGE = 12;
const WALL_REFRESH_MAX = 30;
const GRID_MAX_WIDTH = 880;
const FILTER_FILL_CAP = 6;
export const ADOPTIONS_MAX_WIDTH = 640;

export default function AdoptionsWallScreen() {
  const { colors, scheme } = useAppTheme();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const route = useRoute<Rt>();
  const navigation = useNavigation<Nav>();
  const { user } = useStore();
  const { guest, requireLogin, inviteBar } = useGuestAccess({ treatAsExternal: false });
  const place = adoptionLocalityBySlug(route.params?.city) || adoptionLocalityBySlug(DEFAULT_ADOPTION_SLUG)!;
  const city = place.slug;
  const pageBg = scheme === 'dark' ? colors.bg : '#FFFFFF';

  const [alerts, setAlerts] = useState<ApiAlert[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showInvite, setShowInvite] = useState(false);
  const [askAccount, setAskAccount] = useState(false);
  const [species, setSpecies] = useState<AdoptionSpeciesFilter>('all');
  const [photoLimit, setPhotoLimit] = useState(4);
  const [firstPhotoReady, setFirstPhotoReady] = useState(false);
  const onFirstPhotoSettled = useCallback(() => setFirstPhotoReady(true), []);
  const alertsRef = useRef(alerts);
  alertsRef.current = alerts;
  const loadingRef = useRef(false);
  const fillAttempts = useRef(0);
  const pendingRefresh = useRef<'mine' | 'created' | null>(null);
  const cityRef = useRef(city);
  cityRef.current = city;
  const viewerRef = useRef<string | null | undefined>(undefined);
  const refreshQuietRef = useRef<(reason: 'mine' | 'created') => void>(() => {});
  const loadRef = useRef<(before?: number) => Promise<void>>(async () => {});
  const reloadAfter = useRef(false);
  const onViewableItemsChanged = useRef(
    ({ viewableItems }: { viewableItems: Array<{ index: number | null }> }) => {
      let max = -1;
      for (const item of viewableItems) {
        if (typeof item.index === 'number' && item.index > max) max = item.index;
      }
      if (max < 0) return;
      const next = Math.max(4, max + 1 + 3);
      setPhotoLimit((prev) => (next > prev ? next : prev));
    }
  ).current;
  const viewabilityConfig = useRef({ itemVisiblePercentThreshold: 25, minimumViewTime: 0 }).current;

  const load = useCallback(
    async (before?: number) => {
      if (loadingRef.current) {
        if (!before) reloadAfter.current = true;
        return;
      }
      loadingRef.current = true;
      if (before) setLoadingMore(true);
      let epoch = currentSessionEpoch();
      try {
        const prefetched = before ? null : takeAdoptionWallPrefetch(city);
        let res: { alerts: ApiAlert[]; hasMore: boolean } | null = null;
        if (prefetched) {
          try {
            const wrapped = await prefetched;
            if (sessionEpochCurrent(wrapped.epoch)) {
              res = wrapped.page;
              epoch = wrapped.epoch;
            }
          } catch {
            res = null;
          }
        }
        if (!res) {
          await loadToken();
          epoch = currentSessionEpoch();
          res = await db.adoptionWall(city, before, PAGE);
        }
        if (!sessionEpochCurrent(epoch) || cityRef.current !== city) return;
        setAlerts((prev) => (before ? [...prev, ...res.alerts.filter((a) => !prev.some((p) => p.id === a.id))] : res.alerts));
        setHasMore(res.hasMore);
        setError(null);
      } catch (e: any) {
        if (!sessionEpochCurrent(epoch)) return;
        if (!before) setError(e?.message || 'No pudimos cargar las publicaciones.');
      } finally {
        loadingRef.current = false;
        setLoading(false);
        setLoadingMore(false);
        const again = pendingRefresh.current;
        const reload = reloadAfter.current;
        pendingRefresh.current = null;
        reloadAfter.current = false;
        if (reload) void loadRef.current();
        else if (again) refreshQuietRef.current(again);
      }
    },
    [city]
  );
  loadRef.current = load;

  const refreshQuiet = useCallback(
    async (reason: 'mine' | 'created') => {
      if (loadingRef.current) {
        if (pendingRefresh.current !== 'created') pendingRefresh.current = reason;
        return;
      }
      loadingRef.current = true;
      let epoch = currentSessionEpoch();
      try {
        const loaded = Math.max(PAGE, alertsRef.current.length);
        const limit = Math.min(WALL_REFRESH_MAX, loaded);
        await loadToken();
        epoch = currentSessionEpoch();
        const res = await db.adoptionWall(city, undefined, limit);
        if (!sessionEpochCurrent(epoch) || cityRef.current !== city) return;
        setAlerts(res.alerts);
        setHasMore(res.hasMore);
        if (reason === 'created') setError(null);
      } catch {
        // El muro visible se conserva si la consulta falla.
      } finally {
        loadingRef.current = false;
        const again = pendingRefresh.current;
        const reload = reloadAfter.current;
        pendingRefresh.current = null;
        reloadAfter.current = false;
        if (reload) void loadRef.current();
        else if (again && again !== reason) refreshQuietRef.current(again);
      }
    },
    [city]
  );
  refreshQuietRef.current = refreshQuiet;

  useEffect(() => {
    setPhotoLimit(4);
    setFirstPhotoReady(false);
  }, [city, species]);

  useEffect(() => {
    return navigation.addListener('focus', () => {
      requestAnimationFrame(() => {
        const reason = consumeAdoptionWallRefresh(city);
        if (reason) refreshQuietRef.current(reason);
      });
    });
  }, [navigation, city]);

  useEffect(() => {
    const viewer = user?.id ?? null;
    if (viewerRef.current !== undefined && viewerRef.current !== viewer) {
      setAlerts((prev) => prev.map((alert) => (alert.isLiked ? { ...alert, isLiked: false } : alert)));
    }
    viewerRef.current = viewer;
    setLoading(true);
    setSpecies('all');
    fillAttempts.current = 0;
    load();
  }, [load, user?.id]);

  useEffect(() => {
    const close = () => setAskAccount(false);
    const unsub = navigation.addListener('blur', close);
    return unsub;
  }, [navigation]);

  useEffect(() => {
    if (Platform.OS !== 'web' || askAccount) return;
    const doc = (globalThis as { document?: { body: { style: { overflow: string } }; documentElement: { style: { overflow: string } } } }).document;
    if (!doc) return;
    doc.body.style.overflow = '';
    doc.documentElement.style.overflow = '';
  }, [askAccount]);

  const visible = useMemo(
    () => alerts.filter((alert) => matchesAdoptionSpeciesFilter(alert, species)),
    [alerts, species]
  );
  const gridData = useMemo(
    () => (visible.length % 2 === 1 ? [...visible, null] : visible),
    [visible]
  );

  const loadMore = useCallback(() => {
    if (!hasMore || loadingMore || alerts.length === 0) return;
    const last = alerts[alerts.length - 1];
    load(last.bumpedAt || last.renewedAt || last.createdAt);
  }, [alerts, hasMore, loadingMore, load]);

  useEffect(() => {
    fillAttempts.current = 0;
  }, [species, city]);

  useEffect(() => {
    if (species === 'all' || loading || loadingMore || !hasMore || alerts.length === 0) return;
    if (visible.length >= PAGE || fillAttempts.current >= FILTER_FILL_CAP) return;
    fillAttempts.current += 1;
    loadMore();
  }, [species, visible.length, loading, loadingMore, hasMore, alerts.length, loadMore]);

  const askLogin = useCallback(() => {
    setShowInvite(true);
    requireLogin();
  }, [requireLogin]);

  const openAuth = useCallback(
    (mode: 'login' | 'register') => {
      setAskAccount(false);
      navigation.navigate('Auth', { mode });
    },
    [navigation]
  );

  const onToggleLike = useCallback(
    (alertId: string) => {
      if (guest) {
        askLogin();
        return;
      }
      const current = alerts.find((a) => a.id === alertId);
      if (!current) return;
      const next = !current.isLiked;
      setAlerts((prev) =>
        prev.map((a) =>
          a.id === alertId ? { ...a, isLiked: next, likeCount: Math.max(0, a.likeCount + (next ? 1 : -1)) } : a
        )
      );
      db.alertLike(alertId, next).catch(() => {});
    },
    [alerts, guest, askLogin]
  );

  const openDetail = useCallback(
    (alert: ApiAlert) => navigation.navigate('AdoptionPost', { city, alertId: alert.id }),
    [navigation, city]
  );

  const header = (
    <AdoptionsHeader
      city={city}
      locality={place.locality}
      species={species}
      onSpecies={setSpecies}
      onPublish={() => (guest ? setAskAccount(true) : navigation.navigate('AdoptionPublish', { city }))}
      onMine={() => navigation.navigate('AdoptionMine', { city })}
    />
  );

  const fillingFilter =
    species !== 'all' &&
    visible.length === 0 &&
    hasMore &&
    !error &&
    fillAttempts.current < FILTER_FILL_CAP;
  const empty = alerts.length === 0 && loading && !error ? (
    <AdoptionWallSkeleton dark={scheme === 'dark'} surface={colors.surface} />
  ) : loading || loadingMore || fillingFilter ? (
    <ActivityIndicator style={styles.loader} color={colors.primary} size="large" />
  ) : (
    <View style={styles.empty}>
      <Text style={styles.emptyText}>
        {error ||
          (species === 'all'
            ? `Todavía no hay mascotas en adopción en ${place.locality}.`
            : `No hay publicaciones de esta especie en ${place.locality}.`)}
      </Text>
    </View>
  );

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: pageBg }]} edges={['top', 'bottom']}>
      <FlatList
        data={gridData}
        keyExtractor={(item) => item?.id ?? 'grid-pad'}
        numColumns={2}
        style={[styles.list, { backgroundColor: pageBg }]}
        contentContainerStyle={styles.listContent}
        columnWrapperStyle={visible.length > 0 ? styles.row : undefined}
        ListHeaderComponent={header}
        renderItem={({ item, index }) =>
          item ? (
            <AdoptionGridCard
              alert={item}
              onToggleLike={onToggleLike}
              onOpen={openDetail}
              shareUrl={adoptionPostShareUrl(city, item.id)}
              photoIndex={index}
              loadPhoto={index < photoLimit}
              photoPriority={index === 0 ? 'high' : index < 4 ? 'normal' : 'low'}
              releaseAvatars={firstPhotoReady}
              onPhotoSettled={index === 0 ? onFirstPhotoSettled : undefined}
            />
          ) : (
            <View style={styles.pad} />
          )
        }
        extraData={`${photoLimit}:${firstPhotoReady ? 1 : 0}`}
        viewabilityConfig={viewabilityConfig}
        onViewableItemsChanged={onViewableItemsChanged}
        ListEmptyComponent={empty}
        ListFooterComponent={loadingMore ? <ActivityIndicator style={styles.loader} color={colors.primary} /> : null}
        onEndReached={loadMore}
        onEndReachedThreshold={0.6}
        showsVerticalScrollIndicator={false}
        initialNumToRender={6}
        windowSize={7}
      />
      {guest && showInvite ? inviteBar : null}
      <Modal visible={askAccount} transparent animationType="fade" onRequestClose={() => setAskAccount(false)}>
        <Pressable style={styles.modalBackdrop} onPress={() => setAskAccount(false)}>
          <Pressable onPress={() => {}}>
            <AdoptionAccountPrompt
              title="Publicá una mascota en adopción"
              message="Para publicar y administrar tus mascotas, necesitás una cuenta de Animaldex."
              onLogin={() => openAuth('login')}
              onRegister={() => openAuth('register')}
              onCancel={() => setAskAccount(false)}
            />
          </Pressable>
        </Pressable>
      </Modal>
    </SafeAreaView>
  );
}

function makeStyles(colors: ThemeColors) {
  return StyleSheet.create({
    safe: { flex: 1, backgroundColor: colors.bg },
    list: { flex: 1 },
    listContent: {
      width: '100%',
      maxWidth: GRID_MAX_WIDTH,
      alignSelf: 'center',
      paddingBottom: spacing.xxl,
      paddingHorizontal: 4,
    },
    row: { gap: 6, marginBottom: 2 },
    pad: { flex: 1 },
    loader: { marginTop: spacing.xl },
    empty: { padding: spacing.xl, alignItems: 'center' },
    emptyText: { color: colors.textMuted, fontSize: 14, textAlign: 'center' },
    modalBackdrop: {
      flex: 1,
      backgroundColor: 'rgba(0,0,0,0.45)',
      justifyContent: 'center',
      alignItems: 'center',
      padding: spacing.lg,
    },
  });
}
