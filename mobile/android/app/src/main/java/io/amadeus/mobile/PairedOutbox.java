package io.amadeus.mobile;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;

/** Pure policy shared by the paired composer and its recovery dialog. */
final class PairedOutbox {
  private PairedOutbox() {}

  static String key(String origin, String encryptedToken, String conversation) {
    return prefix(origin, encryptedToken) + conversation;
  }

  static String prefix(String origin, String encryptedToken) {
    try {
      byte[] hash = MessageDigest.getInstance("SHA-256")
          .digest((origin + "\n" + encryptedToken).getBytes(StandardCharsets.UTF_8));
      StringBuilder key = new StringBuilder("message:");
      for (byte b : hash) key.append(String.format("%02x", b));
      return key.append(':').toString();
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  static String validation(String text, int files) {
    if (text.length() > 10000) return "消息最多 10,000 个字符，请缩短或拆分发送。";
    if (files > 4) return "每条消息最多携带 4 个附件。";
    return null;
  }

  static boolean rejected(int status, String code) {
    if ("REPLAY".equals(code) || "DELIVERY_UNKNOWN".equals(code)) return false;
    return status == 400 || status == 401 || status == 403 || status == 404
        || status == 413 || status == 422 || (status == 409 && "BUSY".equals(code));
  }

  static boolean mayRetry(String storedKey, String currentKey, String receipt) {
    return !"pending".equals(storedKey) && storedKey.equals(currentKey) && "missing".equals(receipt);
  }

  static boolean sameDraft(String currentText, String sentText) {
    return currentText.trim().equals(sentText);
  }
}
