import { Tabs, useRouter } from 'expo-router';
import { Pressable, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Icon, type IconName } from '@/ui/components';
import { usePalette } from '@/ui/theme';

const icon = (name: IconName) =>
  function TabIcon({ color }: { color: string }) {
    return <Icon name={name} size={22} color={color} />;
  };

/**
 * Four daily destinations. Completed items live under Reminders > Done, Settings under More;
 * both stay routable (href: null) so existing links like "/settings" keep working.
 */
export default function TabsLayout() {
  const p = usePalette();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  return (
    <Tabs
      screenOptions={{
        headerStyle: { backgroundColor: p.bg },
        headerShadowVisible: false,
        headerTintColor: p.text,
        headerTitleStyle: { fontWeight: '600', fontSize: 18 },
        tabBarStyle: {
          backgroundColor: p.card,
          borderTopColor: p.divider,
          // The bar must include the gesture/navigation inset or its labels sit under the home indicator.
          height: 64 + insets.bottom,
          paddingTop: 6,
          paddingBottom: insets.bottom,
        },
        tabBarLabelStyle: { fontSize: 12, fontWeight: '600', marginBottom: 6 },
        tabBarActiveTintColor: p.primary,
        tabBarInactiveTintColor: p.muted,
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: 'Home',
          headerShown: false,
          tabBarIcon: icon('today'),
          tabBarAccessibilityLabel: 'Home, today',
        }}
      />
      <Tabs.Screen
        name="calendar"
        options={{
          title: 'Calendar',
          tabBarIcon: icon('calendar'),
          tabBarAccessibilityLabel: 'Calendar',
        }}
      />
      <Tabs.Screen
        name="add"
        options={{
          title: 'New',
          // Center create action, inside the bar so it never covers content.
          tabBarButton: () => (
            <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="New reminder"
                onPress={() => router.push('/reminder/edit')}
                style={({ pressed }) => ({
                  width: 52,
                  height: 52,
                  borderRadius: 26,
                  marginTop: -6,
                  alignItems: 'center',
                  justifyContent: 'center',
                  backgroundColor: p.primary,
                  opacity: pressed ? 0.88 : 1,
                })}
              >
                <Icon name="add" size={26} color={p.onPrimary} strokeWidth={2.2} />
              </Pressable>
            </View>
          ),
        }}
      />
      <Tabs.Screen
        name="reminders"
        options={{
          title: 'Reminders',
          tabBarIcon: icon('reminders'),
          tabBarAccessibilityLabel: 'Reminders',
        }}
      />
      <Tabs.Screen
        name="more"
        options={{
          title: 'More',
          tabBarIcon: icon('more'),
          tabBarAccessibilityLabel: 'More: birthdays, meetings, alarms, medication and settings',
        }}
      />
      <Tabs.Screen name="completed" options={{ href: null, title: 'Done' }} />
      <Tabs.Screen name="settings" options={{ href: null, title: 'Settings' }} />
    </Tabs>
  );
}
