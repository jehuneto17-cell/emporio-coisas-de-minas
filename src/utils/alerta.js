import { Alert, Platform } from 'react-native';

// Alert.alert não faz nada no react-native-web — usa window.alert na web.
// `onOk` roda depois que o usuário fecha o aviso.
export function alerta(titulo, mensagem, onOk) {
  if (Platform.OS === 'web') {
    window.alert(mensagem ? `${titulo}\n\n${mensagem}` : titulo);
    if (onOk) onOk();
    return;
  }
  Alert.alert(titulo, mensagem, onOk ? [{ text: 'OK', onPress: onOk }] : undefined);
}
