import analytics from '@react-native-firebase/analytics';

type Params = Record<string, string | number | boolean | undefined>;

export async function trackEvent(name: string, params: Params = {}) {
  const cleanParams = Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined));
  try {
    await analytics().logEvent(name, cleanParams as Record<string, string | number | boolean>);
  } catch {
    // Analytics must never interrupt browsing or affiliate navigation.
  }
}

export function trackScreen(screen: string) {
  return trackEvent('screen_view', { screen_name: screen, screen_class: screen });
}
