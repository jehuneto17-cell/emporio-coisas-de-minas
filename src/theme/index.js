import { Dimensions, Platform } from 'react-native';

export const C = {
  cream: '#fcf9f5',
  brown: '#52170c',
  terra: '#964904',
  ochre: '#d8a360',
  card: '#ffffff',
  muted: '#54433f',
  subtle: '#87726e',
  border: '#dac1bc',
  ink: '#1c1c1a',
  softCream: '#f6efe3',
  chip: '#f0ede9',
  rose: '#ffb4a5',
  greenBg: '#e8f5e9',
  greenFg: '#2e7d32',
  greenLn: '#4caf50',
};

export const fmt = (n) => 'R$ ' + n.toFixed(2).replace('.', ',');

export const isEsgotado = (product) => (product?.stock ?? 1) <= 0;

// Largura útil do app. No desktop (web) o app roda num "celular" de 390px (ver public/index.html);
// Dimensions.get('window') devolveria a largura da JANELA e estouraria banner e grids.
// Mesma regra do @media do public/index.html.
export const APP_W = (() => {
  const { width } = Dimensions.get('window');
  if (Platform.OS !== 'web' || typeof window === 'undefined') return width;
  const h = window.innerHeight;
  const moldura = width > 500 && !(h <= 860 && width <= 600);
  return moldura ? 390 : width;
})();
