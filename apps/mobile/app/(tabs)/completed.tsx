import { FlatList, View } from 'react-native';
import { useCompletedList, useServices } from '@/hooks/data';
import { Banner, Empty, Loading } from '@/ui/components';
import { ItemRow } from '@/ui/ItemRow';
import { usePalette } from '@/ui/theme';

export default function Completed() {
  const p = usePalette();
  const services = useServices();
  const q = useCompletedList();
  const items = q.data?.pages.flat() ?? [];
  return (
    <View style={{ flex: 1, backgroundColor: p.bg }}>
      {q.isLoading ? <Loading /> : null}
      {q.isError ? (
        <Banner
          tone="danger"
          text="Could not load completed reminders."
          action={{ label: 'Retry', onPress: () => void q.refetch() }}
        />
      ) : null}
      <FlatList
        data={items}
        keyExtractor={(i) => i.occurrence_id}
        contentContainerStyle={{ padding: 16, gap: 10 }}
        onEndReachedThreshold={0.5}
        onEndReached={() => q.hasNextPage && !q.isFetchingNextPage && void q.fetchNextPage()}
        refreshing={q.isRefetching}
        onRefresh={() => void services?.syncNow('pull-to-refresh')}
        ListEmptyComponent={
          q.isLoading ? null : (
            <Empty title="Nothing completed yet" hint="Completed reminders show up here." />
          )
        }
        renderItem={({ item }) => <ItemRow item={item} />}
      />
    </View>
  );
}
