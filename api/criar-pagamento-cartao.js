import { FieldValue } from 'firebase-admin/firestore';
import { auth, db } from './_firebaseAdmin.js';

// Cupom no Firestore é texto do admin: value '15%' | 'R$ 11,00', type 'Percentual' | 'Valor fixo' | 'Frete grátis'.
function parseBRL(v) {
  if (typeof v === 'number') return v;
  let t = String(v ?? '').replace(/[^\d.,]/g, '');
  if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.');
  const n = parseFloat(t);
  return Number.isFinite(n) ? n : 0;
}

// Menor total que o pedido pode ter: preço real dos produtos (do Firestore) menos o cupom.
// O pedido é gravado pelo cliente, então o total dele não é confiável por si só.
// ponytail: frete não é recalculado aqui (vem do Melhor Envio); se virar problema, recotar no servidor.
async function totalMinimo(orderData) {
  const itens = Array.isArray(orderData.items) ? orderData.items : [];
  if (itens.length === 0) throw new Error('Pedido sem itens.');

  let subtotal = 0;
  for (const it of itens) {
    const snap = await db.doc(`produtos/${String(it.id)}`).get();
    if (!snap.exists) throw new Error('Produto do pedido não existe mais.');
    const p = snap.data();
    const qty = Number(it.qty) || 1;
    if (p.visible === false || p.status === 'Inativo') throw new Error('Produto indisponível.');
    if ((p.stock ?? 0) < qty) throw new Error(`Estoque insuficiente de ${p.name || 'produto'}.`);
    subtotal += (Number(p.promo) || Number(p.price) || 0) * qty;
  }

  let desconto = 0;
  if (orderData.coupon) {
    const q = await db.collection('cupons').where('code', '==', orderData.coupon).limit(1).get();
    const c = q.empty ? null : q.docs[0].data();
    if (c && String(c.status).toLowerCase() === 'ativo' && !String(c.type).toLowerCase().startsWith('frete')) {
      const v = parseBRL(c.value);
      desconto = String(c.type).toLowerCase().startsWith('percent') ? subtotal * (v / 100) : v;
    }
  }
  return Math.max(0, subtotal - Math.min(desconto, subtotal));
}

// Pedido pago: marca como Pago e baixa o estoque uma única vez (estoqueBaixado evita baixa dupla,
// igual à confirmação manual de PIX do painel admin).
async function confirmarPedido(uid, orderId, orderData) {
  const pedRef = db.doc(`pedidos/${orderId}`);
  const orderRef = db.doc(`users/${uid}/orders/${orderId}`);
  const itens = Array.isArray(orderData.items) ? orderData.items : [];

  const confirmou = await db.runTransaction(async (t) => {
    const pedSnap = await t.get(pedRef);
    if (pedSnap.exists && pedSnap.data().estoqueBaixado === true) return false;

    const refs = itens.map((it) => db.doc(`produtos/${String(it.id)}`));
    const snaps = await Promise.all(refs.map((r) => t.get(r)));
    snaps.forEach((snap, i) => {
      if (!snap.exists) return;
      const novo = Math.max(0, (snap.data().stock ?? 0) - (Number(itens[i].qty) || 1));
      t.update(refs[i], {
        stock: novo,
        ...(novo === 0 ? { status: 'Esgotado' } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      });
    });

    const pago = {
      status: 'Pago',
      estoqueBaixado: true,
      pagamentoConfirmadoEm: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    };
    t.set(pedRef, pago, { merge: true });
    t.set(orderRef, pago, { merge: true });
    return true;
  });

  // Conta o uso do cupom, uma vez só.
  if (confirmou && orderData.coupon) {
    const q = await db.collection('cupons').where('code', '==', orderData.coupon).limit(1).get();
    if (!q.empty) await q.docs[0].ref.update({ uses: FieldValue.increment(1) });
  }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Autenticação necessária.' });

  let decoded;
  try {
    decoded = await auth.verifyIdToken(token);
  } catch (e) {
    console.warn('[criar-pagamento-cartao] token inválido:', e.message);
    return res.status(401).json({ error: 'Sessão inválida ou expirada.' });
  }
  const uid = decoded.uid;

  const MP_ACCESS_TOKEN = process.env.MP_ACCESS_TOKEN;
  if (!MP_ACCESS_TOKEN) return res.status(500).json({ error: 'Token do Mercado Pago não configurado.' });

  const { orderId, description, token: cardToken, installments, paymentMethodId, issuerId } = req.body || {};
  if (!orderId || typeof orderId !== 'string' || !cardToken || !paymentMethodId) {
    return res.status(400).json({ error: 'Dados do pagamento incompletos.' });
  }

  try {
    const orderSnap = await db.doc(`users/${uid}/orders/${orderId}`).get();
    if (!orderSnap.exists) return res.status(404).json({ error: 'Pedido não encontrado.' });
    const orderData = orderSnap.data();

    if (orderData.status === 'Pago') {
      return res.status(409).json({ error: 'Este pedido já foi pago.' });
    }

    // Cobra o total do PEDIDO salvo, nunca o que veio no corpo da requisição.
    const total = Number(orderData.total);
    if (!Number.isFinite(total) || total <= 0) {
      return res.status(400).json({ error: 'Valor do pedido inválido.' });
    }

    let minimo;
    try {
      minimo = await totalMinimo(orderData);
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
    if (total < minimo - 0.01) {
      console.warn('[criar-pagamento-cartao] total abaixo do preço real:', total, '<', minimo);
      return res.status(400).json({ error: 'Valor do pedido inválido.' });
    }

    const response = await fetch('https://api.mercadopago.com/v1/payments', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${MP_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': orderId,
      },
      body: JSON.stringify({
        transaction_amount: parseFloat(total.toFixed(2)),
        description: description || 'Empório Coisas de Minas',
        payment_method_id: paymentMethodId,
        issuer_id: issuerId,
        token: cardToken,
        installments: installments || 1,
        payer: { email: decoded.email || 'cliente@emporiominas.com.br' },
      }),
    });

    const data = await response.json();
    if (!response.ok) {
      console.error('[criar-pagamento-cartao]', data);
      return res.status(response.status).json({ error: data.message || 'Erro ao processar cartão.' });
    }

    if (data.status === 'approved') {
      try {
        await confirmarPedido(uid, orderId, orderData);
      } catch (e) {
        // Cobrança já aprovada: não derruba a resposta, o admin vê o pedido pago no MP e confirma na mão.
        console.error('[criar-pagamento-cartao] pago, mas falhou confirmar pedido', orderId, e.message);
      }
    }

    return res.status(200).json({
      id: data.id,
      status: data.status,
      status_detail: data.status_detail,
    });
  } catch (e) {
    console.error('[criar-pagamento-cartao]', e);
    return res.status(502).json({ error: 'Erro interno ao processar cartão.' });
  }
}
