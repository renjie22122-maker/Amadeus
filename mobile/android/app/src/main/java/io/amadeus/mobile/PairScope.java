package io.amadeus.mobile;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.UUID;
import org.json.*;

/**
 * A receipt belongs to a specific credential. A live operation additionally belongs to one
 * selection.
 */
final class PairScope {
  final String url, encrypted, iv, deviceId, selection;

  PairScope(String url, String encrypted, String iv, String deviceId, String selection) {
    this.url = url;
    this.encrypted = encrypted;
    this.iv = iv;
    this.deviceId = deviceId;
    this.selection = selection;
  }

  boolean same(PairScope other) {
    return other != null
        && url.equals(other.url)
        && encrypted.equals(other.encrypted)
        && iv.equals(other.iv)
        && deviceId.equals(other.deviceId)
        && selection.equals(other.selection);
  }

  String journal() {
    return "commands-v2-" + digest(url + "\n" + deviceId + "\n" + iv + "\n" + encrypted);
  }

  String session() {
    return digest(journal() + "\n" + selection);
  }

  private static String digest(String text) {
    try {
      byte[] hash =
          MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8));
      StringBuilder key = new StringBuilder(64);
      for (byte b : hash)
        key.append(Character.forDigit((b & 255) >>> 4, 16)).append(Character.forDigit(b & 15, 16));
      return key.toString();
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  static boolean validId(String id) {
    if (id == null || id.length() != 36) return false;
    try {
      return UUID.fromString(id).toString().equals(id);
    } catch (IllegalArgumentException e) {
      return false;
    }
  }

  boolean owns(JSONObject command) {
    String device = command.optString("deviceId", "");
    // Legacy pairings have no locally recorded deviceId. HTTPS and the original token
    // authenticate their gateway, and their new journal is still credential-specific.
    return validId(command.optString("id", ""))
        && validId(device)
        && (deviceId.isEmpty() || deviceId.equals(device))
        && "claimed".equals(command.optString("status"));
  }

  static boolean available(
      JSONObject command, JSONArray capabilities, boolean localScreen, long now) {
    String name = command.optString("capability", "");
    if (name.isEmpty()
        || command.optJSONObject("args") == null
        || command.optLong("expiresAt", 0) <= now
        || localScreen && name.startsWith("screen.")) return false;
    for (int i = 0; i < capabilities.length(); i++)
      if (name.equals(capabilities.optString(i))) return true;
    return false;
  }

  static int pollSeconds(int failures) {
    return Math.min(90, 5 << Math.min(5, Math.max(0, failures)));
  }

  static boolean receiptRejected(int status) {
    return switch (status) {
      case 400, 404, 409, 410, 413, 415, 422 -> true;
      default -> false;
    };
  }
}
