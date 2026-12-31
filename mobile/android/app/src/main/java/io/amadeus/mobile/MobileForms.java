package io.amadeus.mobile;

import java.net.URI;
import java.util.Locale;

/** Form policies are independent of Activity lifetimes and never echo the supplied credential. */
final class MobileForms {
  private MobileForms() {}

  static String endpoint(String input, boolean gateway) {
    String value = input.trim();
    try {
      URI uri = new URI(value);
      int port = uri.getPort();
      if ("https".equals(uri.getScheme())
          && uri.getHost() != null
          && uri.getRawUserInfo() == null
          && uri.getRawQuery() == null
          && uri.getRawFragment() == null
          && !uri.getRawAuthority().endsWith(":")
          && port != 0
          && port <= 65535
          && (!gateway || uri.getRawPath().isEmpty() || uri.getRawPath().equals("/"))) {
        return value.replaceAll("/+$", "");
      }
    } catch (Exception ignored) {
      // URI syntax failures include the full URL and may contain sensitive information.
    }
    throw new IllegalArgumentException(
        gateway ? "请填写 HTTPS 网关域名及端口，不要带路径、参数或账号" : "请填写 HTTPS 服务地址，不要带密钥、参数或片段");
  }

  static boolean pairingCode(String code) {
    return code.trim().matches("[A-Za-z0-9_-]{30,100}");
  }

  static boolean contains(String source, String filter) {
    String text = source.toLowerCase(Locale.ROOT);
    for (String part : filter.trim().toLowerCase(Locale.ROOT).split("\\s+")) {
      if (!text.contains(part)) return false;
    }
    return true;
  }

  static String limit(String value, int length) {
    if (value.length() <= length) return value;
    if (length > 0 && Character.isHighSurrogate(value.charAt(length - 1))) length--;
    return value.substring(0, length);
  }

  static String attachmentName(String name) {
    String value = name == null ? "" : name.replaceAll("[\\p{Cntrl}\"\\\\/]", "_").trim();
    if (value.isEmpty() || value.equals(".") || value.equals("..")) return "attachment.bin";
    if (value.length() <= 120) return value;
    int dot = value.lastIndexOf('.');
    String extension = dot > 0 && value.length() - dot <= 20 ? value.substring(dot) : "";
    return limit(value, 120 - extension.length()) + extension;
  }

  static int number(String value, int max) {
    try {
      int result = Integer.parseInt(value.trim());
      if (result >= 1 && result <= max) return result;
    } catch (NumberFormatException ignored) {
    }
    throw new IllegalArgumentException("请输入 1 至 " + max + " 的整数");
  }
}
