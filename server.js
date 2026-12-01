<p align="center">
  <img src="https://img.shields.io/badge/Voice-Group%20Rooms-blueviolet?style=for-the-badge&logo=discord&logoColor=white" alt="Voice Group Rooms"/>
</p>

<h1 align="center">🎙️ RoomsCalling</h1>

<p align="center">
  <b>Sistema de salas de voz em grupo estilo Discord</b><br>
  Crie uma sala • Compartilhe o ID • Fale com até 6 pessoas
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-339933?style=flat-square&logo=nodedotjs&logoColor=white"/>
  <img src="https://img.shields.io/badge/WebSocket-010101?style=flat-square&logo=socketdotio&logoColor=white"/>
  <img src="https://img.shields.io/badge/Android-3DDC84?style=flat-square&logo=android&logoColor=white"/>
  <img src="https://img.shields.io/badge/Sketchware-FF6B00?style=flat-square&logo=androidstudio&logoColor=white"/>
  <img src="https://img.shields.io/badge/Java-ED8B00?style=flat-square&logo=openjdk&logoColor=white"/>
  <img src="https://img.shields.io/badge/License-Proprietary-red?style=flat-square"/>
</p>

---

## ✨ Funcionalidades

| Recurso                                   | Status |
|-------------------------------------------|--------|
| Criar sala com ID aleatório (6 caracteres) | ✅ |
| Entrar por ID válido de uma sala existente | ✅ |
| Listar salas abertas                      | ✅ |
| Listar usuários de cada sala              | ✅ |
| Áudio PCM 16kHz em tempo real             | ✅ |
| Mixagem de vários falantes ao mesmo tempo | ✅ |
| Limite de 6 usuários por sala             | ✅ |
| Dono da sala (transfere ao sair)          | ✅ |
| Mute / Speaker                            | ✅ |
| Reconexão automática com reentrada na sala | ✅ |
| Heartbeat                                 | ✅ |
| Foreground Service                        | ✅ |
| Ping periódico para manter o servidor ativo | ✅ |
| Cancelamento de eco (AEC)                 | ✅ |
| Supressor de ruído                        | ✅ |

---

## 🛠️ Tecnologias

| Camada     | Tecnologia                             |
|------------|----------------------------------------|
| Servidor   | Node.js + `ws`                         |
| Cliente    | Java (Sketchware Pro)                  |
| Áudio      | AudioRecord + AudioTrack               |
| Protocolo  | WebSocket (texto JSON + binário)       |
| Efeitos    | AcousticEchoCanceler + NoiseSuppressor |

---

## 🚀 Servidor

```bash
npm install ws
node server.js
```

| Configuração  | Valor   |
|---------------|---------|
| Porta padrão  | `8080`  |
| Variável      | `PORT`  |
| Máx. usuários | `6`     |

Um `GET` simples na raiz do servidor responde `Voice Group Server OK`. Hospedagens que suspendem o servidor após 30 minutos sem requisições podem ser mantidas ativas cadastrando a URL num monitor como UptimeRobot ou cron-job.org (intervalo de 5 minutos).

---

## 📱 Cliente (Sketchware)

1. Adicione a biblioteca **Java-WebSocket**
2. Cole as classes (pacote `io.azus.calling`):
   - `VoiceCallManager.java`
   - `CallForegroundService.java`
3. Defina a URL do servidor na constante `SERVER_URL` do `VoiceCallManager`
4. Declare as permissões e o Service no `AndroidManifest.xml`

```xml
<uses-permission android:name="android.permission.INTERNET" />
<uses-permission android:name="android.permission.RECORD_AUDIO" />
<uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />
<uses-permission android:name="android.permission.WAKE_LOCK" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE_MICROPHONE" />
<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />

<service
    android:name="io.azus.calling.CallForegroundService"
    android:foregroundServiceType="microphone"
    android:exported="false" />
```

---

## 📡 Protocolo WebSocket

### Cliente → Servidor

| Mensagem | JSON |
|----------|------|
| Registro (nome de usuário) | `{ "type": "register", "uid": "NOME" }` |
| Criar sala | `{ "type": "create_room" }` |
| Entrar na sala | `{ "type": "join_room", "roomId": "ABC123" }` |
| Sair da sala | `{ "type": "leave_room" }` |
| Listar salas abertas | `{ "type": "list_rooms" }` |
| Listar usuários de uma sala | `{ "type": "room_users", "roomId": "ABC123" }` |
| Heartbeat | `{ "type": "heartbeat", "uid": "NOME" }` |

### Servidor → Cliente

| Mensagem | JSON |
|----------|------|
| Registro confirmado | `{ "type": "welcome", "uid": "NOME" }` |
| Sala criada | `{ "type": "room_created", "roomId": "ABC123", "slot": 0, "users": [...] }` |
| Entrou na sala | `{ "type": "room_joined", "roomId": "ABC123", "slot": 1, "users": [...] }` |
| Falha ao entrar | `{ "type": "join_failed", "reason": "not_found" }` ou `"full"` |
| Alguém entrou | `{ "type": "user_joined", "roomId": "ABC123", "uid": "NOME", "slot": 2 }` |
| Alguém saiu | `{ "type": "user_left", "roomId": "ABC123", "uid": "NOME", "slot": 2 }` |
| Usuários da sala | `{ "type": "room_users", "roomId": "ABC123", "users": [{ "uid": "NOME", "slot": 0, "owner": true }] }` |
| Salas abertas | `{ "type": "rooms_list", "rooms": [{ "roomId": "ABC123", "count": 2, "max": 6, "owner": "NOME" }] }` |

### Áudio
Enviado como **mensagem binária** (PCM 16-bit mono 16000Hz).
O servidor repassa o áudio aos outros membros da sala com **1 byte de prefixo** indicando o `slot` de quem está falando, e o cliente mistura cada falante separadamente.

---

## 🎮 Uso no App

### Iniciar o manager
```java
VoiceCalling = VoiceCallManager.getInstance(getApplicationContext(), "", username, new VoiceCallManager.OnCallListener() {
    @Override public void onConnected() {}
    @Override public void onRoomCreated(String roomID) {}
    @Override public void onRoomJoined(String roomID) {}
    @Override public void onJoinFailed(String reason) {}
    @Override public void onUserJoined(String username) {}
    @Override public void onUserLeft(String username) {}
    @Override public void onHangup() {}
    @Override public void onError(String error) {}
});
```

### Comandos
```java
VoiceCalling.createRoom();
VoiceCalling.joinRoom("ABC123");
VoiceCalling.leaveRoom();

VoiceCalling.requestActiveRooms();
VoiceCalling.requestRoomUsers("ABC123");

VoiceCalling.setMuted(true);
VoiceCalling.setSpeakerphone(true);

VoiceCalling.getCurrentRoomId();
VoiceCalling.isInRoom();
```

### Listar salas abertas
```java
VoiceCallManager.Listener.ActiveRooms(new VoiceCallManager.OnActiveRooms() {
    @Override
    public void ActiveRooms(ArrayList<HashMap<String, Object>> ActiveRooms) {
        // roomID, count, max, owner
    }
});
```

### Listar usuários de uma sala
```java
VoiceCallManager.Listener.RoomListUsers(new VoiceCallManager.OnRoomListUsers() {
    @Override
    public void Users(String roomID, ArrayList<HashMap<String, Object>> Users) {
        // uid, username, owner, slot, me
    }
});
```

### Foreground Service
```java
CallForegroundService.start(getApplicationContext(), VoiceCalling);
CallForegroundService.stop(getApplicationContext());
CallForegroundService.pingServer();
```

---

## 📦 Estrutura do Projeto

```
RoomsCalling/
├── server.js                  # Servidor de salas WebSocket
├── package.json
├── package-lock.json
├── node_modules/
├── VoiceCallManager.java      # Lógica de voz + WebSocket + listeners
├── CallForegroundService.java # Serviço em primeiro plano + ping
├── LICENSE                    # Licença proprietária
└── README.md
```

---

## ⚠️ Requisitos

- `RECORD_AUDIO`
- `FOREGROUND_SERVICE`
- `FOREGROUND_SERVICE_MICROPHONE` (Android 14+)
- `POST_NOTIFICATIONS` (Android 13+)
- Internet / WebSocket (`wss://` em servidores com HTTPS)

---

## 📄 Licença

**PROPRIETARY LICENSE — ALL RIGHTS RESERVED**

Copyright (c) 2026 nicolasteles853. All Rights Reserved.

This software, source code, and associated documentation files (the "Software") are the exclusive property of the copyright holder.

Except for viewing the source code as permitted by the GitHub Terms of Service while hosted in a public repository, no license or right is granted to any person or entity to use, copy, modify, or distribute this Software for any purpose.

Without prior express written permission from the copyright holder, you may NOT:
- Use, run, or deploy the Software in any personal, academic, or commercial environment
- Copy, modify, merge, publish, distribute, sublicense, rent, lease, transfer, or sell copies of the Software
- Reverse engineer, decompile, or disassemble the Software
- Remove or alter any copyright or proprietary notices

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.

IN NO EVENT SHALL THE COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

Consulte o arquivo [LICENSE](./LICENSE) para o texto completo da licença.

---

<p align="center">
  <img src="https://img.shields.io/badge/Made%20with-❤️-red?style=for-the-badge"/>
  <img src="https://img.shields.io/badge/Status-Private-important?style=for-the-badge"/>
</p>
