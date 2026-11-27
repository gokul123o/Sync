import { Stack } from 'expo-router';
import { Screen } from '@/ui/components';
import { MoreList } from '@/ui/MoreList';

export default function FeaturesHub() {
  return (
    <Screen>
      <Stack.Screen options={{ title: 'More' }} />
      <MoreList />
    </Screen>
  );
}
