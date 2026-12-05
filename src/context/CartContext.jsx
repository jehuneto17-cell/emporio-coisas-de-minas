import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { useAuth } from './AuthContext';
import { fmt } from '../theme';
import {
  getCartItems,
  setCartItem,
  deleteCartItem,
  clearCartItems,
  getCupons,
} from '../services/firestore';

const CartContext = createContext(null);

const SHIPPING_FEE = 15.9;

// O admin grava cupom como texto: value '15%' | 'R$ 11,00' | 'Frete grátis', min 'R$ 80,00',
// expires 'dd/mm/aaaa'. Converte para número/Date.
function parseBRL(v) {
  if (typeof v === 'number') return v;
  let t = String(v ?? '').replace(/[^\d.,]/g, '');
  if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.'); // 1.234,50
  const n = parseFloat(t);
  return Number.isFinite(n) ? n : 0;
}

function parseDataBR(v) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(v || ''));
  return m ? new Date(+m[3], +m[2] - 1, +m[1], 23, 59, 59) : null;
}

// Calcula o desconto em R$ de um cupom sobre o subtotal. Frete grátis não dá desconto no subtotal.
function calcDesconto(cupom, subtotal) {
  if (!cupom || cupom.freteGratis || subtotal < (cupom.minOrder || 0)) return 0;
  const bruto = cupom.percentual
    ? subtotal * (cupom.valor / 100)
    : cupom.valor;
  return Math.min(subtotal, Math.max(0, bruto));
}

export function CartProvider({ children }) {
  const { user } = useAuth();
  const [items, setItems] = useState([]);
  const [coupon, setCoupon] = useState('');
  const [couponApplied, setCouponApplied] = useState(false);
  const [couponError, setCouponError] = useState('');
  const [couponData, setCouponData] = useState(null);
  // true enquanto a leitura inicial do Firestore não terminou (só quando logado).
  const [hydrating, setHydrating] = useState(false);

  // Hidrata quando o usuário loga; limpa quando desloga (sem deletar do Firestore).
  useEffect(() => {
    if (!user) {
      setItems([]);
      return;
    }
    setHydrating(true);
    getCartItems(user.uid)
      .then((data) => setItems(data))
      .catch((e) => console.warn('[Cart] hydration error', e))
      .finally(() => setHydrating(false));
  }, [user]);

  // Adiciona um item. Se já existir (mesmo id), soma à quantidade.
  const addItem = useCallback((item) => {
    if (!item || !item.id) return;
    setItems((arr) => {
      const exists = arr.find((x) => x.id === item.id);
      if (exists) {
        const somado = exists.qty + (item.qty ?? 1);
        const updated = { ...exists, qty: exists.stock > 0 ? Math.min(somado, exists.stock) : somado };
        if (user) setCartItem(user.uid, updated).catch((e) => console.warn('[Cart]', e));
        return arr.map((x) => x.id === item.id ? updated : x);
      }
      const newItem = { ...item, qty: item.qty ?? 1 };
      if (user) setCartItem(user.uid, newItem).catch((e) => console.warn('[Cart]', e));
      return [...arr, newItem];
    });
  }, [user]);

  const removeItem = useCallback((id) => {
    setItems((arr) => arr.filter((x) => x.id !== id));
    if (user) deleteCartItem(user.uid, id).catch((e) => console.warn('[Cart]', e));
  }, [user]);

  // qty <= 0 remove o item.
  const updateQuantity = useCallback((id, qty) => {
    if (qty <= 0) {
      setItems((arr) => arr.filter((x) => x.id !== id));
      if (user) deleteCartItem(user.uid, id).catch((e) => console.warn('[Cart]', e));
      return;
    }
    setItems((arr) => {
      const item = arr.find((x) => x.id === id);
      if (!item) return arr;
      const updated = { ...item, qty };
      if (user) setCartItem(user.uid, updated).catch((e) => console.warn('[Cart]', e));
      return arr.map((x) => x.id === id ? updated : x);
    });
  }, [user]);

  const clearCart = useCallback(() => {
    setItems([]);
    if (user) clearCartItems(user.uid).catch((e) => console.warn('[Cart]', e));
  }, [user]);

  const subtotal = useMemo(
    () => items.reduce((sum, x) => sum + x.price * x.qty, 0),
    [items]
  );

  const totalItems = useMemo(
    () => items.reduce((sum, x) => sum + x.qty, 0),
    [items]
  );

  const applyCoupon = useCallback(async (code) => {
    const trimmed = (code ?? '').trim().toUpperCase();
    setCoupon(trimmed);
    setCouponError('');
    if (!trimmed) {
      setCouponApplied(false);
      setCouponData(null);
      return false;
    }
    try {
      const cupons = await getCupons();
      const found = cupons.find(
        (c) => (c.code || c.codigo || '').toUpperCase() === trimmed
      );
      if (!found) {
        setCouponApplied(false);
        setCouponData(null);
        setCouponError('Cupom inválido ou não encontrado.');
        return false;
      }
      const fail = (msg) => {
        setCouponApplied(false);
        setCouponData(null);
        setCouponError(msg);
        return false;
      };
      if ((found.status || '').toLowerCase() !== 'ativo') {
        return fail('Este cupom não está mais ativo.');
      }
      const validade = parseDataBR(found.expires);
      if (validade && validade < new Date()) return fail('Este cupom expirou.');
      if (found.limit > 0 && (found.uses || 0) >= found.limit) {
        return fail('Este cupom atingiu o limite de usos.');
      }
      const minOrder = parseBRL(found.min ?? found.minOrder ?? found.minimo);
      if (subtotal < minOrder) {
        return fail(`Pedido mínimo de ${fmt(minOrder)} para usar este cupom.`);
      }
      const tipo = (found.type || '').toLowerCase();
      const freteGratis = tipo.startsWith('frete');
      const percentual = tipo.startsWith('percent') || String(found.value || '').includes('%');
      const valor = parseBRL(found.value ?? found.discountValue ?? found.valor ?? found.discount);
      if (!freteGratis && valor <= 0) return fail('Este cupom não está configurado corretamente.');
      setCouponData({ ...found, freteGratis, percentual, valor, minOrder });
      setCouponApplied(true);
      return true;
    } catch (e) {
      console.warn('[Cupom] erro ao buscar cupons:', e);
      setCouponError('Erro ao validar cupom. Tente novamente.');
      setCouponApplied(false);
      setCouponData(null);
      return false;
    }
  }, [subtotal]);

  const removeCoupon = useCallback(() => {
    setCoupon('');
    setCouponApplied(false);
    setCouponData(null);
    setCouponError('');
  }, []);

  const shipping = items.length ? SHIPPING_FEE : 0;
  const discount = couponApplied && couponData && items.length ? calcDesconto(couponData, subtotal) : 0;
  const freteGratis = !!(couponApplied && couponData?.freteGratis);
  const total = Math.max(0, subtotal + shipping - discount);

  const value = {
    items,
    hydrating,
    coupon,
    setCoupon,
    couponApplied,
    couponError,
    couponData,
    applyCoupon,
    removeCoupon,
    addItem,
    removeItem,
    updateQuantity,
    clearCart,
    subtotal,
    totalItems,
    shipping,
    discount,
    freteGratis,
    total,
  };

  return <CartContext.Provider value={value}>{children}</CartContext.Provider>;
}

export function useCart() {
  const ctx = useContext(CartContext);
  if (!ctx) {
    throw new Error('useCart deve ser usado dentro de um <CartProvider>.');
  }
  return ctx;
}
