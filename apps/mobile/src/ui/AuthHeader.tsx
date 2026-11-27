import { Text, View, useWindowDimensions } from 'react-native';
import Svg, { Circle, Path } from 'react-native-svg';
import { BrandMark } from './components';
import { space, type, usePalette } from './theme';

/**
 * Brand header for the sign-in screens: the mark, the name, the promise, and a quiet layered
 * landscape. Purely decorative; screen readers get the title and tagline only.
 */
export function AuthHeader({ title }: { title: string }) {
  const p = usePalette();
  const { width } = useWindowDimensions();
  const h = 150;
  return (
    <View style={{ marginHorizontal: -space.lg, marginTop: -space.lg }}>
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{ height: h, backgroundColor: p.highlight, overflow: 'hidden' }}
      >
        <Svg width={width} height={h} viewBox="0 0 360 150" preserveAspectRatio="xMidYMax slice">
          <Circle cx="286" cy="38" r="16" fill={p.card} opacity={0.75} />
          <Path
            d="M0 112 L52 62 L96 100 L150 44 L214 108 L262 74 L312 112 L360 84 V150 H0 Z"
            fill={p.primary}
            opacity={0.32}
          />
          <Path
            d="M0 128 L64 82 L118 118 L176 70 L236 124 L296 92 L360 126 V150 H0 Z"
            fill={p.primary}
            opacity={0.58}
          />
          <Path
            d="M0 140 C60 126 120 146 180 138 C240 130 300 146 360 136 V150 H0 Z"
            fill={p.primary}
          />
        </Svg>
      </View>
      <View style={{ paddingHorizontal: space.lg, paddingTop: space.lg, gap: 4 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.md }}>
          <BrandMark size={40} />
          <Text style={{ ...type.display, fontSize: 34, lineHeight: 40, color: p.text }}>
            LifeSync
          </Text>
        </View>
        <Text style={{ ...type.body, color: p.muted }}>Your life. In sync.</Text>
        <Text
          accessibilityRole="header"
          style={{ ...type.title, color: p.text, marginTop: space.lg }}
        >
          {title}
        </Text>
      </View>
    </View>
  );
}
