package io.amadeus.mobile;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import javax.crypto.*;
import javax.crypto.spec.GCMParameterSpec;
import org.json.*;

public final class AgentClient {
  static final class HttpFailure extends IOException {
    final int status;
    final String code;

    HttpFailure(int status, JSONObject result) {
      super(result.optString("error", "HTTP " + status));
      this.status = status;
      this.code = result.optString("code", "");
    }
  }

  static final Object PAIR_LOCK = new Object();
  private static final Object KEY_LOCK = new Object();
  final Context context;
  String frozenBase, frozenToken, frozenPair;
  PairScope scope;

  static PairScope current(Context c) {
    synchronized (PAIR_LOCK) {
      var p = c.getSharedPreferences("pair", 0);
      return new PairScope(
          p.getString("url", ""),
          p.getString("token", ""),
          p.getString("iv", ""),
          p.getString("deviceId", ""),
          p.getString("selection", ""));
    }
  }

  AgentClient freeze() throws Exception {
    synchronized (PAIR_LOCK) {
      if (scope != null) {
        ensureSelected();
        return this;
      }
      PairScope selected = current(context);
      if (selected.url.isEmpty() || selected.encrypted.isEmpty() || selected.iv.isEmpty())
        throw new IOException("请先配对电脑");
      frozenBase = endpoint(selected.url);
      frozenPair = selected.encrypted;
      frozenToken = token(selected);
      scope = selected;
    }
    return this;
  }

  boolean matchesCurrent() {
    synchronized (PAIR_LOCK) {
      return scope == null || scope.same(current(context));
    }
  }

  private void ensureSelected() throws IOException {
    if (reads.isCancelled() || Thread.currentThread().isInterrupted())
      throw new InterruptedIOException("Request superseded");
    if (!matchesCurrent()) throw new IOException("电脑或凭证已切换，请在原会话核对操作结果");
  }

  AgentClient(Context c) {
    context = c.getApplicationContext();
  }

  static String endpoint(String value) throws Exception {
    URI uri = new URI(value.trim());
    if (!"https".equals(uri.getScheme())
        || uri.getHost() == null
        || uri.getUserInfo() != null
        || uri.getQuery() != null
        || uri.getFragment() != null
        || uri.getPort() > 65535
        || uri.getPort() == 0
        || (uri.getRawPath() != null
            && !uri.getRawPath().isEmpty()
            && !uri.getRawPath().equals("/")))
      throw new Exception("Use an HTTPS origin, without a path or credentials.");
    return value.trim().replaceAll("/+$", "");
  }

  javax.crypto.SecretKey key() throws Exception {
    synchronized (KEY_LOCK) {
      KeyStore store = KeyStore.getInstance("AndroidKeyStore");
      store.load(null);
      if (!store.containsAlias("amadeus-pair")) {
        KeyGenerator generator =
            KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(
            new KeyGenParameterSpec.Builder(
                    "amadeus-pair", KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build());
        generator.generateKey();
      }
      return (javax.crypto.SecretKey) store.getKey("amadeus-pair", null);
    }
  }

  void save(String url, String token) throws Exception {
    save(url, token, "");
  }

  void save(String url, String token, String deviceId) throws Exception {
    synchronized (PAIR_LOCK) {
      if (!token.matches("[A-Za-z0-9_-]{43}")
          || !deviceId.isEmpty() && !PairScope.validId(deviceId))
        throw new IOException("电脑返回的配对信息无效");
      remember();
      Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
      cipher.init(Cipher.ENCRYPT_MODE, key());
      if (!context
          .getSharedPreferences("pair", 0)
          .edit()
          .putString("url", endpoint(url))
          .putString("deviceId", deviceId)
          .putString("selection", java.util.UUID.randomUUID().toString())
          .putString("iv", Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP))
          .putString(
              "token",
              Base64.encodeToString(
                  cipher.doFinal(token.getBytes(StandardCharsets.UTF_8)), Base64.NO_WRAP))
          .commit()) throw new IOException("无法保存配对信息");
      remember();
    }
  }

  private String token(PairScope p) throws Exception {
    Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
    cipher.init(
        Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, Base64.decode(p.iv, Base64.NO_WRAP)));
    return new String(
        cipher.doFinal(Base64.decode(p.encrypted, Base64.NO_WRAP)), StandardCharsets.UTF_8);
  }

  static android.content.SharedPreferences commandPreferences(Context context) {
    // Never replay old URL-only records. The current credential may belong to a
    // different device or conversation at the same origin.
    return context.getSharedPreferences(current(context).journal(), 0);
  }

  void remember() throws Exception {
    synchronized (PAIR_LOCK) {
      var current = context.getSharedPreferences("pair", 0);
      String url = current.getString("url", "");
      if (url.isEmpty() || !current.contains("token")) return;
      JSONObject saved =
          new JSONObject()
              .put("url", url)
              .put("deviceId", current.getString("deviceId", ""))
              .put("token", current.getString("token", ""))
              .put("iv", current.getString("iv", ""));
      if (!context
          .getSharedPreferences("computers", 0)
          .edit()
          .putString(url, saved.toString())
          .commit()) throw new IOException("无法保存已配对电脑");
    }
  }

  JSONArray computers() throws Exception {
    remember();
    JSONArray result = new JSONArray();
    for (String url : context.getSharedPreferences("computers", 0).getAll().keySet())
      result.put(new JSONObject().put("url", url).put("name", new URI(url).getHost()));
    return result;
  }

  void choose(String url) throws Exception {
    synchronized (PAIR_LOCK) {
      remember();
      String saved = context.getSharedPreferences("computers", 0).getString(url, null);
      if (saved == null) throw new IOException("Computer is not paired");
      JSONObject value = new JSONObject(saved);
      if (!url.equals(endpoint(value.getString("url")))) throw new IOException("配对地址不匹配");
      if (!context
          .getSharedPreferences("pair", 0)
          .edit()
          .putString("url", endpoint(value.getString("url")))
          .putString("deviceId", value.optString("deviceId", ""))
          .putString("selection", java.util.UUID.randomUUID().toString())
          .putString("token", value.getString("token"))
          .putString("iv", value.getString("iv"))
          .commit()) throw new IOException("无法切换电脑");
    }
  }

  final ReadCancellation reads = new ReadCancellation();

  void cancelRead() {
    reads.cancel();
  }

  JSONObject call(String path, JSONObject body) throws Exception {
    freeze();
    return request(frozenBase, path, body, frozenToken, this);
  }

  static JSONObject request(String base, String path, JSONObject body, String token)
      throws Exception {
    return request(base, path, body, token, null);
  }

  static JSONObject request(
      String base, String path, JSONObject body, String token, AgentClient owner) throws Exception {
    if (owner != null) owner.ensureSelected();
    if (!path.startsWith("/v1/") || path.indexOf('#') >= 0 || path.indexOf('\\') >= 0)
      throw new IOException("请求地址无效");
    HttpURLConnection connection =
        (HttpURLConnection) new URL(endpoint(base) + path).openConnection();
    if (owner != null && body == null && !owner.reads.attach(connection)) {
      connection.disconnect();
      throw new IOException("Request superseded");
    }
    connection.setInstanceFollowRedirects(false);
    connection.setUseCaches(false);
    connection.setConnectTimeout(body == null ? 8000 : 15000);
    connection.setReadTimeout(body == null ? 10000 : 20000);
    connection.setRequestProperty("Accept", "application/json");
    if (token != null) connection.setRequestProperty("Authorization", "Bearer " + token);
    try {
      if (body != null) {
        byte[] requestBytes = body.toString().getBytes(StandardCharsets.UTF_8);
        connection.setRequestMethod("POST");
        connection.setDoOutput(true);
        // Stream once. Never allow buffered POST replay on redirect or authentication.
        connection.setFixedLengthStreamingMode(requestBytes.length);
        connection.setRequestProperty("Content-Type", "application/json");
        if (owner != null) owner.ensureSelected();
        try (var out = connection.getOutputStream()) {
          if (owner != null) owner.ensureSelected();
          out.write(requestBytes);
        }
      }
      int status = connection.getResponseCode();
      if (owner != null) owner.ensureSelected();
      if (status >= 300 && status < 400)
        throw new IOException("Redirect refused. Use the final HTTPS origin.");
      InputStream input = status < 400 ? connection.getInputStream() : connection.getErrorStream();
      if (input == null) throw new HttpFailure(status, new JSONObject());
      byte[] bytes;
      try (input) {
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int count;
        while ((count = input.read(buffer)) != -1) {
          if (output.size() + count > 2 * 1024 * 1024) throw new IOException("Response too large");
          output.write(buffer, 0, count);
        }
        bytes = output.toByteArray();
      }
      if (owner != null) owner.ensureSelected();
      JSONObject result;
      try {
        result = new JSONObject(new String(bytes, StandardCharsets.UTF_8));
      } catch (JSONException malformed) {
        if (status >= 400) throw new HttpFailure(status, new JSONObject());
        throw new IOException("电脑返回的数据格式无效");
      }
      if (status >= 400) throw new HttpFailure(status, result);
      return result;
    } finally {
      connection.disconnect();
      if (owner != null) owner.reads.release(connection);
    }
  }
}
