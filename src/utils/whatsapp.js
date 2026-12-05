import { fmt } from '../theme';
import { getConfigLoja } from '../services/firestore';

// Número padrão, usado só se o admin ainda não cadastrou o WhatsApp em Configurações.
export const LOJA_WHATSAPP = '5535998539441';

// O admin guarda o número como o dono digitou ("(35) 99853-9441"). Aqui vira só dígitos com DDI 55.
export function numeroWhatsApp(valor) {
  const d = String(valor || '').replace(/\D/g, '');
  if (d.length < 10 || d.length > 13) return LOJA_WHATSAPP;
  return d.startsWith('55') && d.length >= 12 ? d : `55${d}`;
}

// Lê o número do admin (configuracoes/loja.whatsapp). Falha de rede/regra cai no padrão.
export async function carregarNumeroWhatsApp() {
  try {
    const cfg = await getConfigLoja();
    return numeroWhatsApp(cfg?.whatsapp);
  } catch {
    return LOJA_WHATSAPP;
  }
}

// Monta o link wa.me com o resumo do pedido já escrito.
export function linkPedidoWhatsApp({ numero = LOJA_WHATSAPP, orderId, nome, items, subtotal, discount, coupon, frete, total, retirada, endereco }) {
  const linhas = [
    'Olá! Fiz um pedido pelo app do Empório Coisas de Minas.',
    '',
    `*Pedido #${String(orderId).slice(-6)}*`,
    ...items.map((i) => `• ${i.qty}x ${i.name} — ${fmt(i.price * i.qty)}`),
    '',
    `Subtotal: ${fmt(subtotal)}`,
  ];
  if (discount > 0) linhas.push(`Desconto${coupon ? ` (${coupon})` : ''}: − ${fmt(discount)}`);
  linhas.push(retirada ? 'Retirada na loja' : `Frete: ${frete == null ? 'a combinar' : fmt(frete)}`);
  linhas.push(`*Total: ${fmt(total)}*`, '');
  if (!retirada && endereco) {
    const e = endereco;
    linhas.push(
      `Entrega: ${e.street || ''}${e.number ? `, ${e.number}` : ''}${e.complement ? ` — ${e.complement}` : ''}`,
      `${e.neighborhood ? `${e.neighborhood} · ` : ''}${e.city || ''} ${e.state || ''} · CEP ${e.cep || ''}`,
      ''
    );
  }
  if (nome) linhas.push(`Cliente: ${nome}`, '');
  linhas.push('Como posso pagar?');
  return `https://wa.me/${numero}?text=${encodeURIComponent(linhas.join('\n'))}`;
}
