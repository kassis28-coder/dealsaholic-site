import { Stack, useLocalSearchParams } from 'expo-router';
import { useMemo, useState } from 'react';
import { FlatList, StyleSheet, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { DealCard } from '@/components/deal-card';
import { ScreenState } from '@/components/screen-state';
import { colors } from '@/constants/colors';
import { useDeals } from '@/context/deals-context';
import { dealKey, retailerName } from '@/types/deal';

export default function RetailerDealsScreen() {
  const { name } = useLocalSearchParams<{ name: string }>();
  const { deals } = useDeals();
  const decoded = decodeURIComponent(name || 'Retailer');
  const [query, setQuery] = useState('');
  const items = useMemo(() => {
    const term = query.trim().toLowerCase();
    return deals.filter((deal) => retailerName(deal) === decoded && (!term || `${deal.title} ${deal.discountCode || ''}`.toLowerCase().includes(term)));
  }, [decoded, deals, query]);
  return <>
    <Stack.Screen options={{ title: decoded }} />
    <FlatList data={items} keyExtractor={dealKey} renderItem={({ item }) => <DealCard deal={item} />} contentContainerStyle={styles.content} ListHeaderComponent={<View style={styles.search}><Ionicons name="search" size={19} color={colors.muted} /><TextInput value={query} onChangeText={setQuery} placeholder={`Search ${decoded} deals`} placeholderTextColor={colors.muted} style={styles.searchInput} autoCapitalize="none" clearButtonMode="while-editing" /></View>} ListEmptyComponent={<ScreenState title={query.trim() ? 'No matching deals' : 'No active deals'} message={query.trim() ? 'Try another product name or code.' : undefined} />} />
  </>;
}

const styles = StyleSheet.create({ content: { padding: 16, flexGrow: 1, backgroundColor: colors.cream }, search: { height: 50, marginBottom: 14, paddingHorizontal: 14, borderRadius: 14, flexDirection: 'row', alignItems: 'center', gap: 9, backgroundColor: colors.card, borderWidth: 1, borderColor: colors.line }, searchInput: { flex: 1, color: colors.ink, fontSize: 15 } });
