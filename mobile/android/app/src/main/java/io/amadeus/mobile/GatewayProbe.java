package io.amadeus.mobile;

import java.net.*;
import javax.net.ssl.SSLException;

/** An unauthenticated, read-only probe. Never pass a saved device or a pairing code here. */
final class GatewayProbe {
  interface Probe {
    void get(String origin, String path) throws Exception;
  }

  private GatewayProbe() {}

  static final String OK = "已收到 Amadeus 设备网关的验证请求。核对域名后，在电脑生成配对码，5 分钟内完成配对。";

  static String check(String raw, Probe probe) {
    final String endpoint;
    try {
      endpoint = MobileForms.endpoint(raw, true);
    } catch (IllegalArgumentException ex) {
      return "请填 HTTPS 网关地址，不要复制电脑的 127.0.0.1 地址、管理页或配对码。";
    }
    String host = URI.create(endpoint).getHost();
    if (host.equalsIgnoreCase("localhost") || host.startsWith("127.") || host.equals("[::1]"))
      return "本机地址指向手机自身。请填电脑的私网 HTTPS 网关地址。";
    try {
      probe.get(endpoint, "/v1/conversations");
    } catch (AgentClient.HttpFailure failure) {
      if (failure.status == 401 && "AUTH".equals(failure.code)) return OK;
      if (failure.status == 502 || failure.status == 503 || failure.status == 504)
        return "已到达代理，电脑网关未响应。请在常驻助手检查设备连接入口和转发端口。";
    } catch (UnknownHostException ex) {
      return "找不到域名。请确认手机和电脑已连接同一 Tailscale 私网，核对完整域名。";
    } catch (SSLException ex) {
      return "HTTPS 证书验证失败。请核对完整域名、证书和手机时间。";
    } catch (SocketTimeoutException | ConnectException | NoRouteToHostException ex) {
      return "无法连接。请检查两端私网连接、电脑是否休眠以及 HTTPS 转发端口。";
    } catch (Exception ex) {
      // Do not show arbitrary server or transport text.
    }
    return "未识别到 Amadeus 设备网关。请核对地址和端口，不要填写 8810 管理页面。";
  }
}
