import React, { useState, useEffect } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, ScrollView, StyleSheet,
  Modal, ActivityIndicator, Platform, Alert, Image, Linking,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { SafeAreaView } from 'react-native-safe-area-context';
import { C, fmt } from '../theme';
import { useAuth } from '../context/AuthContext';
import { useCart } from '../context/CartContext';
import { linkPedidoWhatsApp, carregarNumeroWhatsApp, LOJA_WHATSAPP } from '../utils/whatsapp';
import { addOrder, getAddresses, getProductById, addPedidoAdmin, getUserProfile } from '../services/firestore';

const CEP_ORIGEM = '37902308';

const MOTOTAXI_CIDADES = ['itau de minas', 'passos'];
const MOTOTAXI_PRICE = 8.0;
const MOTOTAXI_OPTION = {
  id: 'mototaxi',
  name: 'Mototaxi',
  price: MOTOTAXI_PRICE,
  delivery_time: null,
  company: { name: 'Mototaxi Local' },
};

function normalizeCity(city) {
  return (city || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function isMototaxiCity(city) {
  return MOTOTAXI_CIDADES.includes(normalizeCity(city));
}

const PRODUCTION_API_BASE = 'https://emporio-coisas-de-minas.vercel.app';

function getApiBaseUrl() {
  if (Platform.OS === 'web') {
    // Na web, usa caminho relativo — funciona tanto em produção (Vercel)
    // quanto em desenvolvimento local (o dev server do Expo já serve /api também)
    return '';
  }
  // No nativo (iOS/Android), sempre aponta para produção — nunca localhost,
  // que não existe/não é acessível a partir de um dispositivo físico ou emulador.
  return PRODUCTION_API_BASE;
}

const API_BASE = getApiBaseUrl();

const FRETE_API_URL = `${API_BASE}/api/calcular-frete`;
const mapaLoja = require('../../assets/mapa-loja.png');

const LOJA_ENDERECO = 'Rua dos Piantinos, 657 — Bairro Muarama — Passos, MG';
const LOJA_MAPS_URL = 'https://www.google.com/maps/search/?api=1&query=Rua+dos+Piantinos+657+Muarama+Passos+MG+37902-308';

export default function CheckoutScreen({ navigation }) {
  const { isAuthenticated, user } = useAuth();
  const { items, totalItems, subtotal, discount, freteGratis, coupon, couponApplied, clearCart } = useCart();

  async function getAuthToken() {
    if (!user) return null;
    try {
      return await user.getIdToken();
    } catch (e) {
      console.warn('[Auth] erro ao obter token:', e.message);
      return null;
    }
  }

  const [deliveryMode, setDeliveryMode] = useState('delivery'); // 'delivery' | 'pickup'
  const [showAuthModal, setShowAuthModal] = useState(false);
  const [confirming, setConfirming] = useState(false);

  // Endereço
  const [deliveryAddress, setDeliveryAddress] = useState(null);
  const [loadingAddress, setLoadingAddress] = useState(false);

  // Frete
  const [shippingOptions, setShippingOptions] = useState([]);
  const [method, setMethod] = useState(null);
  const [loadingShipping, setLoadingShipping] = useState(false);
  const [shippingError, setShippingError] = useState(null);

  const [checkoutError, setCheckoutError] = useState('');
  const [numeroLoja, setNumeroLoja] = useState(LOJA_WHATSAPP);

  // WhatsApp que recebe os pedidos — cadastrado pelo dono em Configurações do admin.
  useEffect(() => { carregarNumeroWhatsApp().then(setNumeroLoja); }, []);

  useEffect(() => {
    if (!isAuthenticated) {
      setShowAuthModal(true);
    }
  }, []);

  // Carrega endereço padrão do usuário
  useEffect(() => {
    if (!user?.uid) return;
    setLoadingAddress(true);
    getAddresses(user.uid)
      .then((list) => {
        if (!list || list.length === 0) return;
        const def = list.find((a) => a.isDefault) || list[0];
        setDeliveryAddress(def);
      })
      .catch((e) => console.warn('[Checkout] getAddresses error', e))
      .finally(() => setLoadingAddress(false));
  }, [user?.uid]);

  // Calcula frete quando o CEP do endereço está disponível
  useEffect(() => {
    if (!deliveryAddress?.cep) return;
    const cepDest = deliveryAddress.cep.replace(/\D/g, '');
    if (cepDest.length === 8) {
      calculateShipping(cepDest);
    }
  }, [deliveryAddress?.cep]);

  async function calculateShipping(cepDest) {
    setLoadingShipping(true);
    setShippingError(null);
    setShippingOptions([]);
    setMethod(null);

    // Busca dados de peso/dimensões de cada item do carrinho no Firestore
    // Fallback seguro: se o produto não tiver dados, usa valores padrão
    let totalWeight = 0;
    let maxHeight = 10;
    let maxWidth = 15;
    let totalLength = 0;

    try {
      const productDataList = await Promise.all(
        items.map(item => getProductById(String(item.id)))
      );
      productDataList.forEach((product, idx) => {
        const qty = items[idx]?.qty || 1;
        const w = product?.weight || 0.3;
        const h = product?.weightHeight || 10;
        const wi = product?.weightWidth || 15;
        const l = product?.weightLength || 10;
        totalWeight += w * qty;
        maxHeight = Math.max(maxHeight, h);
        maxWidth = Math.max(maxWidth, wi);
        totalLength += l * qty;
      });
    } catch (e) {
      console.warn('[Frete] erro ao buscar dimensões dos produtos, usando fallback:', e);
      totalWeight = 1;
      maxHeight = 10;
      maxWidth = 15;
      totalLength = 20;
    }

    // Garante mínimos exigidos pelo Melhor Envio
    totalWeight = Math.max(totalWeight, 0.1);
    maxHeight = Math.max(maxHeight, 2);
    maxWidth = Math.max(maxWidth, 11);
    totalLength = Math.max(totalLength, 16);

    const body = {
      from: { postal_code: CEP_ORIGEM },
      to: { postal_code: cepDest },
      package: {
        height: Math.round(maxHeight),
        width: Math.round(maxWidth),
        length: Math.round(totalLength),
        weight: parseFloat(totalWeight.toFixed(2)),
      },
      options: { receipt: false, own_hand: false },
      services: '',
    };

    // Timeout de 15s para o fetch nunca travar o spinner indefinidamente.
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);

    try {
      const authToken = await getAuthToken();

      const res = await fetch(FRETE_API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const data = await res.json();

      // O Melhor Envio devolve um array de transportadoras quando OK.
      // Qualquer outra coisa (ex.: { message: 'Unauthenticated.' }) é erro.
      if (!res.ok || !Array.isArray(data)) {
        const apiMsg = data?.message || data?.error;
        console.error('[Frete] resposta inesperada da API:', apiMsg || data);
        setShippingError(
          apiMsg
            ? `Não foi possível calcular o frete (${apiMsg}).`
            : 'Não foi possível calcular o frete. Tente novamente.'
        );
        return;
      }

      // Transportadoras preferidas — mostradas primeiro quando disponíveis
      const PREFERRED_SERVICES = ['.Package', 'PAC', 'SEDEX', 'Express'];

      const allValid = data
        .filter((opt) => !opt.error)
        .sort((a, b) => parseFloat(a.price) - parseFloat(b.price));

      const preferred = allValid.filter((opt) => PREFERRED_SERVICES.includes(opt.name));

      // Se nenhuma preferida cobrir o CEP, mostra todas as disponíveis como fallback
      const valid = preferred.length > 0 ? preferred : allValid;

      if (valid.length === 0) {
        console.warn('[Frete] nenhuma transportadora disponível para o CEP', cepDest);
        setShippingError('Nenhuma opção de frete disponível para este CEP.');
      } else {
        // Mototaxi: terceira opção, só para clientes em Itaú de Minas ou Passos
        const cityEligible = isMototaxiCity(deliveryAddress?.city);
        const finalOptions = cityEligible ? [...valid, MOTOTAXI_OPTION] : valid;
        setShippingOptions(finalOptions);
        // Fora de Itaú de Minas/Passos: seleciona automaticamente a opção mais barata (PAC)
        setMethod(valid[0].id);
      }
    } catch (e) {
      console.error('[Frete] erro no fetch:', e?.message, e);
      setShippingError(
        e?.name === 'AbortError'
          ? 'O cálculo de frete demorou demais. Tente novamente.'
          : 'Não foi possível calcular o frete. Verifique o CEP.'
      );
    } finally {
      clearTimeout(timeoutId);
      setLoadingShipping(false);
    }
  }

  const selectedOption = shippingOptions.find((o) => o.id === method) || null;
  const isMototaxiSelected = selectedOption?.id === 'mototaxi';
  const shippingCost = selectedOption ? parseFloat(selectedOption.price) : 0;
  const effectiveShippingCost = deliveryMode === 'pickup' || freteGratis ? 0 : shippingCost;
  const checkoutTotal = Math.max(0, subtotal - discount + effectiveShippingCost);

  function cleanUndefined(obj) {
    if (obj === null || obj === undefined) return null;
    if (Array.isArray(obj)) return obj.map(cleanUndefined);
    if (typeof obj === 'object') {
      return Object.fromEntries(
        Object.entries(obj)
          .filter(([, v]) => v !== undefined)
          .map(([k, v]) => [k, cleanUndefined(v)])
      );
    }
    return obj;
  }

  async function handleConfirm() {
    if (!user?.uid) {
      setShowAuthModal(true);
      return;
    }
    if (deliveryMode === 'delivery' && !deliveryAddress) {
      setCheckoutError('Adicione um endereço de entrega antes de continuar.');
      return;
    }
    if (deliveryMode === 'delivery' && !method && !shippingError) {
      setCheckoutError('Aguarde o cálculo do frete ou tente novamente.');
      return;
    }
    setCheckoutError('');
    setConfirming(true);
    try {
      const shippingMethod = deliveryMode === 'pickup'
        ? 'Retirada na loja'
        : isMototaxiSelected ? 'mototaxi' : (selectedOption?.name || '');
      const shippingCompany = deliveryMode === 'pickup'
        ? ''
        : isMototaxiSelected ? 'Mototaxi Local' : (selectedOption?.company?.name || '');
      const address = deliveryMode === 'pickup'
        ? { label: 'Retirada na loja', city: 'Passos', state: 'MG' }
        : deliveryAddress;
      const deliveryCity = deliveryMode === 'delivery' && isMototaxiSelected ? deliveryAddress?.city : undefined;

      // Pagamento é combinado com a loja pelo WhatsApp: o pedido nasce 'Pendente' e o dono
      // confirma o pagamento no painel (que também baixa o estoque).
      const orderId = await addOrder(user.uid, cleanUndefined({
        items,
        subtotal,
        discount,
        coupon: couponApplied ? coupon : '',
        shipping: effectiveShippingCost,
        total: checkoutTotal,
        paymentMethod: 'whatsapp',
        deliveryMode,
        shippingMethod: shippingMethod || method,
        shippingCompany,
        shippingCost: effectiveShippingCost,
        deliveryCity,
        deliveryAddress: address || null,
        status: 'Pendente',
      }));

      try {
        const userProfile = await getUserProfile(user.uid);
        await addPedidoAdmin(user.uid, orderId, cleanUndefined({
          items,
          total: checkoutTotal,
          subtotal,
          discount,
          coupon: couponApplied ? coupon : '',
          deliveryMode,
          shippingMethod,
          shippingCompany,
          shippingCost: effectiveShippingCost,
          deliveryCity,
          deliveryAddress: address,
          paymentMethod: 'whatsapp',
          status: 'Pendente',
        }), {
          ...(userProfile || {}),
          name: userProfile?.name || user.displayName || user.email || 'Cliente',
          email: userProfile?.email || user.email || '',
          phone: userProfile?.phone || '',
        });
      } catch (e) {
        console.warn('[Checkout] addPedidoAdmin error', e);
      }

      const whatsappUrl = linkPedidoWhatsApp({
        numero: numeroLoja,
        orderId,
        nome: user.displayName || user.email || '',
        items,
        subtotal,
        discount,
        coupon: couponApplied ? coupon : '',
        frete: deliveryMode === 'delivery' && !selectedOption ? null : effectiveShippingCost,
        total: checkoutTotal,
        retirada: deliveryMode === 'pickup',
        endereco: deliveryAddress,
      });

      clearCart();
      // Tenta abrir o WhatsApp já; se o navegador bloquear, a tela seguinte tem o botão.
      Linking.openURL(whatsappUrl).catch(() => {});
      navigation.navigate('OrderConfirmation', { orderId, paymentStatus: 'whatsapp', whatsappUrl });
    } catch (e) {
      console.warn('[Checkout] error', e);
      setCheckoutError('Não foi possível confirmar seu pedido. Verifique sua conexão e tente novamente.');
    } finally {
      setConfirming(false);
    }
  }

  const shippingLabel = deliveryMode === 'pickup'
    ? 'Retirada na loja'
    : selectedOption
      ? `Frete ${selectedOption.company?.name || selectedOption.name}`
      : 'Frete';

  function abrirLocalizacaoLoja() {
    Linking.openURL(LOJA_MAPS_URL).catch((e) => {
      console.warn('[Checkout] erro ao abrir mapa:', e.message);
    });
  }

  return (
    <SafeAreaView style={styles.container} edges={['top']}>
      {/* Modal de autenticação */}
      <Modal
        visible={showAuthModal}
        transparent
        animationType="fade"
        onRequestClose={() => setShowAuthModal(false)}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalBox}>
            <Ionicons name="bag-outline" size={40} color={C.brown} style={{ alignSelf: 'center', marginBottom: 4 }} />
            <Text style={styles.modalTitle}>Finalizar compra</Text>
            <Text style={styles.modalDesc}>
              Entre na sua conta para salvar seu pedido e acompanhar a entrega.
            </Text>
            <TouchableOpacity
              style={styles.modalBtnPrimary}
              onPress={() => { setShowAuthModal(false); navigation.navigate('Login'); }}
            >
              <Text style={styles.modalBtnPrimaryText}>Entrar / Criar conta</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.modalBtnSecondary}
              onPress={() => setShowAuthModal(false)}
            >
              <Text style={styles.modalBtnSecondaryText}>Continuar como visitante</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Header */}
      <View style={styles.header}>
        <TouchableOpacity style={styles.iconBtn} onPress={() => navigation.goBack()}>
          <Ionicons name="chevron-back" size={22} color={C.brown} />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Checkout</Text>
        <View style={{ width: 38 }} />
      </View>

      {/* Progress */}
      <View style={styles.progress}>
        {[
          { label: 'Carrinho', done: true },
          { label: 'Pagamento', active: true },
          { label: 'Confirmação', pending: true },
        ].map((s, i) => (
          <React.Fragment key={i}>
            <View style={styles.progressStep}>
              <View style={[styles.progressCircle, s.done && styles.circleDone, s.active && styles.circleActive]}>
                {s.done ? <Ionicons name="checkmark" size={13} color="#fff" /> : <Text style={[styles.circleNum, s.active && { color: '#fff' }]}>{i + 1}</Text>}
              </View>
              <Text style={[styles.progressLabel, s.active && styles.labelActive]}>{s.label}</Text>
            </View>
            {i < 2 && <View style={[styles.progressLine, s.done && styles.lineDone]} />}
          </React.Fragment>
        ))}
      </View>

      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ padding: 16, paddingBottom: 130 }}>
        {/* Modo de entrega */}
        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Text style={styles.cardIcon}>🚚</Text>
            <Text style={styles.cardTitle}>Como quer receber?</Text>
          </View>
          <View style={{ flexDirection: 'row', gap: 10 }}>
            <TouchableOpacity
              style={[styles.deliveryModeBtn, deliveryMode === 'delivery' && styles.deliveryModeBtnActive]}
              onPress={() => { setDeliveryMode('delivery'); setCheckoutError(''); }}
            >
              <Ionicons name="car-outline" size={20} color={deliveryMode === 'delivery' ? '#fff' : C.muted} />
              <Text style={[styles.deliveryModeTxt, deliveryMode === 'delivery' && styles.deliveryModeTxtActive]}>
                Receber em casa
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.deliveryModeBtn, deliveryMode === 'pickup' && styles.deliveryModeBtnActive]}
              onPress={() => { setDeliveryMode('pickup'); setCheckoutError(''); }}
            >
              <Ionicons name="storefront-outline" size={20} color={deliveryMode === 'pickup' ? '#fff' : C.muted} />
              <Text style={[styles.deliveryModeTxt, deliveryMode === 'pickup' && styles.deliveryModeTxtActive]}>
                Retirar na loja
              </Text>
            </TouchableOpacity>
          </View>
          {deliveryMode === 'pickup' && (
            <TouchableOpacity
              activeOpacity={0.8}
              onPress={abrirLocalizacaoLoja}
              style={{
                marginTop: 12,
                borderRadius: 12,
                overflow: 'hidden',
                backgroundColor: '#fff',
                borderWidth: 1,
                borderColor: C.border,
              }}
            >
              <Image
                source={mapaLoja}
                style={{ width: '100%', height: 140, backgroundColor: C.chip }}
                resizeMode="cover"
              />
              <View style={{ padding: 12, gap: 3 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <Ionicons name="location" size={16} color={C.terra} />
                  <Text style={{ fontSize: 13, color: C.terra, fontFamily: 'WorkSans_600SemiBold' }}>
                    Empório Coisas de Minas
                  </Text>
                </View>
                <Text style={{ fontSize: 12, color: C.muted, fontFamily: 'WorkSans_400Regular' }}>
                  {LOJA_ENDERECO}
                </Text>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 6 }}>
                  <Ionicons name="navigate-outline" size={12} color={C.subtle} />
                  <Text style={{ fontSize: 11, color: C.subtle, fontFamily: 'WorkSans_400Regular' }}>
                    Toque para abrir no Google Maps
                  </Text>
                </View>
                <Text style={{ fontSize: 12, color: C.muted, fontFamily: 'WorkSans_400Regular', marginTop: 6 }}>
                  Combine o pagamento pelo WhatsApp e apresente o código do pedido na loja para retirar.
                </Text>
              </View>
            </TouchableOpacity>
          )}
        </View>

        {/* Address */}
        {deliveryMode === 'delivery' && (
        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Text style={styles.cardIcon}>📍</Text>
            <Text style={styles.cardTitle}>Endereço de Entrega</Text>
            <TouchableOpacity style={{ marginLeft: 'auto' }} onPress={() => navigation.navigate('Addresses')}>
              <Text style={styles.changeBtn}>Alterar</Text>
            </TouchableOpacity>
          </View>
          {loadingAddress ? (
            <ActivityIndicator size="small" color={C.brown} style={{ marginVertical: 8 }} />
          ) : deliveryAddress ? (
            <>
              <Text style={styles.addrName}>{deliveryAddress.label || 'Endereço'}</Text>
              <Text style={styles.addrLine}>
                {deliveryAddress.street}{deliveryAddress.number ? `, ${deliveryAddress.number}` : ''}
                {deliveryAddress.complement ? ` — ${deliveryAddress.complement}` : ''}
              </Text>
              <Text style={styles.addrCity}>
                {deliveryAddress.city} · {deliveryAddress.state} · CEP {deliveryAddress.cep}
              </Text>
            </>
          ) : (
            <Text style={styles.addrLine}>
              {isAuthenticated
                ? 'Nenhum endereço cadastrado. Toque em "Alterar" para adicionar.'
                : 'Faça login para usar um endereço salvo.'}
            </Text>
          )}
          {selectedOption && (
            <View style={styles.deliveryHint}>
              <Ionicons name="time-outline" size={14} color={C.muted} />
              <Text style={styles.deliveryText}>
                {isMototaxiSelected ? (
                  <Text style={styles.deliveryBold}>Entrega em até 1 dia útil</Text>
                ) : (
                  <>
                    Entrega em até{' '}
                    <Text style={styles.deliveryBold}>{selectedOption.delivery_time} dias úteis</Text>
                  </>
                )}
              </Text>
            </View>
          )}
        </View>
        )}

        {/* Shipping */}
        {deliveryMode === 'delivery' && (
        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Text style={styles.cardIcon}>📦</Text>
            <Text style={styles.cardTitle}>Método de Envio</Text>
          </View>

          {loadingShipping && (
            <View style={styles.shippingLoader}>
              <ActivityIndicator size="small" color={C.brown} />
              <Text style={styles.shippingLoaderText}>Calculando frete…</Text>
            </View>
          )}

          {!loadingShipping && shippingError && (
            <View style={styles.shippingErrorWrap}>
              <Ionicons name="alert-circle-outline" size={20} color={C.terra} />
              <Text style={styles.shippingErrorText}>{shippingError}</Text>
              {deliveryAddress?.cep && (
                <TouchableOpacity
                  style={styles.retryBtn}
                  onPress={() => calculateShipping(deliveryAddress.cep.replace(/\D/g, ''))}
                >
                  <Text style={styles.retryBtnText}>Tentar novamente</Text>
                </TouchableOpacity>
              )}
            </View>
          )}

          {!loadingShipping && !shippingError && shippingOptions.length === 0 && !deliveryAddress && (
            <Text style={styles.shippingPlaceholder}>
              Adicione um endereço de entrega para calcular o frete.
            </Text>
          )}

          {!loadingShipping && shippingOptions.map((opt) => {
            const isMoto = opt.id === 'mototaxi';
            return (
              <TouchableOpacity
                key={opt.id}
                onPress={() => setMethod(opt.id)}
                style={[styles.shippingOpt, method === opt.id && styles.shippingOptActive]}
              >
                <View style={[styles.radio, method === opt.id && styles.radioActive]}>
                  {method === opt.id && <View style={styles.radioDot} />}
                </View>
                <View style={styles.shippingInfo}>
                  <Text style={styles.shippingTitle}>{isMoto ? '🏍️ Mototaxi' : opt.name}</Text>
                  <Text style={styles.shippingSub}>
                    {isMoto ? 'Mototaxi Itaú/Passos · 1 dia útil' : `${opt.company?.name} · ${opt.delivery_time} dias úteis`}
                  </Text>
                </View>
                <Text style={styles.shippingPrice}>{fmt(parseFloat(opt.price))}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
        )}

        {/* Pagamento */}
        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Text style={styles.cardIcon}>💬</Text>
            <Text style={styles.cardTitle}>Pagamento pelo WhatsApp</Text>
          </View>
          <Text style={{ fontSize: 13, color: C.muted, fontFamily: 'WorkSans_400Regular', lineHeight: 19 }}>
            Ao confirmar, seu pedido é registrado e abrimos o WhatsApp da loja com o resumo pronto.
            Lá você combina a forma de pagamento (PIX, cartão ou dinheiro) e a entrega.
          </Text>
        </View>

        {/* Summary */}
        <View style={styles.card}>
          <Text style={styles.summaryTitle}>Resumo</Text>
          <SummaryRow label={`${totalItems} ${totalItems === 1 ? 'item' : 'itens'}`} value={fmt(subtotal)} />
          <SummaryRow
            label={shippingLabel}
            value={deliveryMode === 'pickup' || freteGratis ? 'Grátis' : loadingShipping ? '…' : effectiveShippingCost > 0 ? fmt(effectiveShippingCost) : '—'}
          />
          {couponApplied && <SummaryRow label="Desconto" value={`− ${fmt(discount)}`} highlight />}
          <View style={styles.summaryDivider} />
          <View style={styles.totalRow}>
            <Text style={styles.totalLabel}>Total</Text>
            <Text style={styles.totalValue}>{fmt(checkoutTotal)}</Text>
          </View>
        </View>
      </ScrollView>

      {checkoutError ? (
        <View style={{ marginHorizontal: 16, marginBottom: 8, backgroundColor: '#fdecea', borderRadius: 10, padding: 12, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <Ionicons name="alert-circle-outline" size={18} color="#c0392b" />
          <Text style={{ flex: 1, fontSize: 13, color: '#c0392b', fontFamily: 'WorkSans_500Medium' }}>
            {checkoutError}
          </Text>
          <TouchableOpacity onPress={() => setCheckoutError('')}>
            <Ionicons name="close" size={16} color="#c0392b" />
          </TouchableOpacity>
        </View>
      ) : null}

      <View style={styles.bottomBar}>
        <TouchableOpacity
          style={[styles.confirmBtn, confirming && { opacity: 0.6 }]}
          onPress={handleConfirm}
          disabled={confirming}
        >
          {confirming
            ? <ActivityIndicator color="#fff" />
            : <Text style={styles.confirmText}>
                {`Enviar pedido pelo WhatsApp · ${fmt(checkoutTotal)}`}
              </Text>
          }
        </TouchableOpacity>
        <View style={styles.secureHint}>
          <Ionicons name="lock-closed-outline" size={11} color={C.subtle} />
          <Text style={styles.secureText}>Você combina o pagamento direto com a loja</Text>
        </View>
      </View>
    </SafeAreaView>
  );
}

function SummaryRow({ label, value, highlight }) {
  return (
    <View style={styles.summaryRow}>
      <Text style={styles.summaryLabel}>{label}</Text>
      <Text style={[styles.summaryValue, highlight && styles.summaryHighlight]}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: C.cream },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingVertical: 10 },
  iconBtn: { width: 38, height: 38, borderRadius: 19, borderWidth: 1, borderColor: C.border, backgroundColor: '#fff', alignItems: 'center', justifyContent: 'center' },
  headerTitle: { fontSize: 18, color: C.brown, fontFamily: 'PlusJakartaSans_700Bold' },
  progress: { flexDirection: 'row', alignItems: 'flex-start', paddingHorizontal: 24, paddingBottom: 14 },
  progressStep: { alignItems: 'center', gap: 6 },
  progressLine: { flex: 1, height: 2, backgroundColor: C.border, marginTop: 13, marginHorizontal: 6 },
  lineDone: { backgroundColor: C.brown },
  progressCircle: { width: 28, height: 28, borderRadius: 14, backgroundColor: '#fff', borderWidth: 1.5, borderColor: C.border, alignItems: 'center', justifyContent: 'center' },
  circleDone: { backgroundColor: C.brown, borderWidth: 0 },
  circleActive: { backgroundColor: C.terra, borderWidth: 0 },
  circleNum: { fontSize: 12, color: C.subtle, fontFamily: 'PlusJakartaSans_700Bold' },
  progressLabel: { fontSize: 11, color: C.subtle, fontFamily: 'WorkSans_500Medium' },
  labelActive: { color: C.terra, fontFamily: 'WorkSans_600SemiBold' },
  card: { backgroundColor: C.card, borderRadius: 16, padding: 16, marginBottom: 12 },
  cardHeader: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 10 },
  cardIcon: { fontSize: 15 },
  cardTitle: { fontSize: 15, color: C.brown, fontFamily: 'PlusJakartaSans_600SemiBold' },
  changeBtn: { fontSize: 12, color: C.terra, fontFamily: 'WorkSans_600SemiBold' },
  addrName: { fontSize: 14, color: C.ink, fontFamily: 'WorkSans_600SemiBold' },
  addrLine: { fontSize: 14, color: C.muted, fontFamily: 'WorkSans_400Regular', marginTop: 3 },
  addrCity: { fontSize: 13, color: C.subtle, fontFamily: 'WorkSans_400Regular', marginTop: 2 },
  deliveryHint: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 12, paddingTop: 10, borderTopWidth: 1, borderTopColor: C.border, borderStyle: 'dashed' },
  deliveryText: { fontSize: 12, color: C.muted, fontFamily: 'WorkSans_400Regular' },
  deliveryBold: { color: C.brown, fontFamily: 'WorkSans_600SemiBold' },
  shippingLoader: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 14 },
  shippingLoaderText: { fontSize: 13, color: C.muted, fontFamily: 'WorkSans_400Regular' },
  shippingErrorWrap: { alignItems: 'center', gap: 8, paddingVertical: 14 },
  shippingErrorText: { fontSize: 13, color: C.muted, fontFamily: 'WorkSans_400Regular', textAlign: 'center' },
  retryBtn: { paddingHorizontal: 20, paddingVertical: 8, borderRadius: 8, borderWidth: 1, borderColor: C.terra },
  retryBtnText: { fontSize: 13, color: C.terra, fontFamily: 'WorkSans_600SemiBold' },
  shippingPlaceholder: { fontSize: 13, color: C.muted, fontFamily: 'WorkSans_400Regular', paddingVertical: 10 },
  shippingOpt: { borderWidth: 1, borderColor: C.border, borderRadius: 10, padding: 12, flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 8 },
  shippingOptActive: { borderColor: C.brown, backgroundColor: '#f6f3ef' },
  radio: { width: 20, height: 20, borderRadius: 10, backgroundColor: '#fff', borderWidth: 1.5, borderColor: C.border, alignItems: 'center', justifyContent: 'center' },
  radioActive: { backgroundColor: C.brown, borderColor: C.brown },
  radioDot: { width: 7, height: 7, borderRadius: 3.5, backgroundColor: '#fff' },
  shippingInfo: { flex: 1 },
  shippingTitle: { fontSize: 14, color: C.ink, fontFamily: 'WorkSans_600SemiBold' },
  shippingSub: { fontSize: 12, color: C.muted, fontFamily: 'WorkSans_400Regular', marginTop: 2 },
  shippingPrice: { fontSize: 14, color: C.brown, fontFamily: 'PlusJakartaSans_700Bold' },
  mpBadge: { marginLeft: 'auto', width: 22, height: 22, borderRadius: 11, backgroundColor: '#009ee3', alignItems: 'center', justifyContent: 'center' },
  mpText: { fontSize: 10, color: '#fff', fontFamily: 'PlusJakartaSans_700Bold' },
  payTabs: { flexDirection: 'row', gap: 8, marginBottom: 14 },
  payTab: { flex: 1, height: 36, borderRadius: 8, backgroundColor: '#fff', borderWidth: 1, borderColor: C.border, alignItems: 'center', justifyContent: 'center' },
  payTabActive: { backgroundColor: C.brown, borderWidth: 0 },
  payTabText: { fontSize: 13, color: C.muted, fontFamily: 'WorkSans_500Medium' },
  payTabTextActive: { color: '#fff', fontFamily: 'WorkSans_600SemiBold' },
  pixWrap: { alignItems: 'center', gap: 14 },
  qrCode: { width: 140, height: 140, borderRadius: 8, borderWidth: 1, borderColor: C.border, backgroundColor: C.chip, alignItems: 'center', justifyContent: 'center' },
  qrText: { fontSize: 12, color: C.muted, fontFamily: 'WorkSans_400Regular' },
  pixCopy: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: C.chip, borderRadius: 8, padding: 10, alignSelf: 'stretch' },
  pixCode: { flex: 1, fontSize: 11, color: C.muted, fontFamily: 'WorkSans_400Regular' },
  copyBtn: { width: 32, height: 32, borderRadius: 8, backgroundColor: C.terra, alignItems: 'center', justifyContent: 'center' },
  countdownRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  countdownText: { fontSize: 13, color: C.terra, fontFamily: 'WorkSans_600SemiBold' },
  emptyState: { alignItems: 'center', paddingVertical: 24, gap: 8 },
  emptyStateText: { fontSize: 13, color: C.muted, fontFamily: 'WorkSans_400Regular', textAlign: 'center' },
  fieldLabel: { fontSize: 12, color: C.brown, fontFamily: 'WorkSans_600SemiBold', marginBottom: 6, letterSpacing: 0.5 },
  cardInput: { height: 46, borderRadius: 10, backgroundColor: '#fff', borderWidth: 1, borderColor: C.border, paddingHorizontal: 12, fontSize: 14, color: C.ink, fontFamily: 'WorkSans_400Regular' },
  summaryTitle: { fontSize: 15, color: C.brown, fontFamily: 'PlusJakartaSans_600SemiBold', marginBottom: 8 },
  summaryRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 5 },
  summaryLabel: { fontSize: 13, color: C.muted, fontFamily: 'WorkSans_500Medium' },
  summaryValue: { fontSize: 13, color: C.ink, fontFamily: 'WorkSans_600SemiBold' },
  summaryHighlight: { color: C.terra },
  summaryDivider: { height: 1, backgroundColor: C.border, opacity: 0.7, marginVertical: 8 },
  totalRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' },
  totalLabel: { fontSize: 15, color: C.brown, fontFamily: 'PlusJakartaSans_700Bold' },
  totalValue: { fontSize: 18, color: C.brown, fontFamily: 'PlusJakartaSans_800ExtraBold' },
  bottomBar: { position: 'absolute', bottom: 0, left: 0, right: 0, backgroundColor: '#fff', borderTopWidth: 1, borderTopColor: C.border, paddingHorizontal: 18, paddingTop: 14, paddingBottom: 26 },
  confirmBtn: { height: 52, borderRadius: 12, backgroundColor: C.terra, alignItems: 'center', justifyContent: 'center' },
  confirmText: { color: '#fff', fontSize: 16, fontFamily: 'PlusJakartaSans_700Bold' },
  secureHint: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 4, marginTop: 8 },
  secureText: { fontSize: 11, color: C.subtle, fontFamily: 'WorkSans_400Regular' },
  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', alignItems: 'center', justifyContent: 'center', padding: 24 },
  modalBox: { backgroundColor: C.cream, borderRadius: 20, padding: 24, width: '100%', gap: 12, borderWidth: 1, borderColor: C.border },
  modalTitle: { fontSize: 20, color: C.brown, fontFamily: 'PlusJakartaSans_800ExtraBold', textAlign: 'center' },
  modalDesc: { fontSize: 14, color: C.muted, fontFamily: 'WorkSans_400Regular', textAlign: 'center', marginBottom: 4 },
  modalBtnPrimary: { height: 50, borderRadius: 12, backgroundColor: C.brown, alignItems: 'center', justifyContent: 'center' },
  modalBtnPrimaryText: { color: '#fff', fontSize: 15, fontFamily: 'PlusJakartaSans_700Bold' },
  modalBtnSecondary: { height: 50, borderRadius: 12, borderWidth: 1.5, borderColor: C.border, alignItems: 'center', justifyContent: 'center' },
  modalBtnSecondaryText: { color: C.muted, fontSize: 15, fontFamily: 'WorkSans_500Medium' },
  deliveryModeBtn: { flex: 1, height: 52, borderRadius: 10, borderWidth: 1.5, borderColor: C.border, alignItems: 'center', justifyContent: 'center', gap: 6, backgroundColor: '#fff' },
  deliveryModeBtnActive: { backgroundColor: C.brown, borderColor: C.brown },
  deliveryModeTxt: { fontSize: 12, color: C.muted, fontFamily: 'WorkSans_600SemiBold', textAlign: 'center' },
  deliveryModeTxtActive: { color: '#fff' },
});
