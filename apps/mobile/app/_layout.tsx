import '@/background'; // registers the background task at module load (required by TaskManager)
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Stack, useRouter, useSegments } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { useInvalidateOnDataChange, useServices } from '@/hooks/data';
import { setNavigator, startRuntime } from '@/runtime';
import { useUi } from '@/store/ui';
import { usePalette } from '@/ui/theme';

function ToastHost() {
  const toast = useUi((s) => s.toast);
  const clear = useUi((s) => s.clearToast);
  const p = usePalette();
  useEffect(() => {
    if (!toast) return;
    // An undo window needs a little longer than a plain confirmation.
    const t = setTimeout(clear, toast.action ? 6000 : 4000);
    return () => clearTimeout(t);
  }, [toast, clear]);
  if (!toast) return null;
  const error = toast.tone === 'error';
  return (
    <View
      pointerEvents="box-none"
      style={{ position: 'absolute', left: 16, right: 16, bottom: 28 }}
    >
      <View
        accessibilityRole="alert"
        accessibilityLiveRegion="polite"
        accessibilityLabel={toast.text}
        style={{
          backgroundColor: error ? p.danger : p.text,
          paddingVertical: 6,
          paddingLeft: 16,
          paddingRight: 8,
          borderRadius: 12,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 12,
          minHeight: 52,
        }}
      >
        <Pressable accessibilityLabel="Dismiss message" onPress={clear} style={{ flex: 1 }}>
          <Text style={{ color: p.bg, fontWeight: '500', fontSize: 15 }}>{toast.text}</Text>
        </Pressable>
        {toast.action ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={toast.action.label}
            onPress={() => {
              const a = toast.action;
              clear();
              void a?.run();
            }}
            style={{ minHeight: 44, paddingHorizontal: 12, justifyContent: 'center' }}
          >
            <Text
              style={{
                color: p.bg,
                fontWeight: '700',
                fontSize: 15,
                textDecorationLine: 'underline',
              }}
            >
              {toast.action.label}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

function Gate() {
  useInvalidateOnDataChange();
  const router = useRouter();
  const segments = useSegments();
  const services = useServices();
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const p = usePalette();

  useEffect(() => {
    if (!services) return;
    const refresh = () => void services.session.isSignedIn().then(setSignedIn);
    refresh();
    const offChange = services.session.onChange(refresh);
    const offExpired = services.session.onExpired(() =>
      useUi.getState().showToast('Your session expired. Please sign in again.', 'error'),
    );
    return () => {
      offChange();
      offExpired();
    };
  }, [services]);

  useEffect(() => {
    setNavigator((path) => router.push(path as never));
    startRuntime().catch((e) => console.warn('runtime start failed', e));
    return () => setNavigator(null);
  }, [router]);

  const inAuth = segments[0] === '(auth)';
  useEffect(() => {
    if (signedIn === null) return;
    if (!signedIn && !inAuth) router.replace('/login');
    if (signedIn && inAuth) router.replace('/');
  }, [signedIn, inAuth, router]);

  return (
    <>
      <StatusBar style="auto" />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: p.bg },
          headerShadowVisible: false,
          headerTitleStyle: { fontWeight: '600', fontSize: 18 },
          headerTintColor: p.text,
          contentStyle: { backgroundColor: p.bg },
        }}
      >
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen name="(auth)" options={{ headerShown: false }} />
        <Stack.Screen name="reminder/[id]" options={{ title: 'Reminder' }} />
        <Stack.Screen name="reminder/edit" options={{ title: 'Reminder' }} />
        <Stack.Screen name="notifications" options={{ title: 'Notifications' }} />
        <Stack.Screen name="sync" options={{ title: 'Synchronization' }} />
      </Stack>
      <ToastHost />
    </>
  );
}

export default function RootLayout() {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
      }),
  );
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <QueryClientProvider client={client}>
          <Gate />
        </QueryClientProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
