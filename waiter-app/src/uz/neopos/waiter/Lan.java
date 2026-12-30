package uz.neopos.waiter;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.net.Socket;
import java.net.URL;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/** Поиск главной кассы в локальной сети. Без классов Android: проверяется на обычной Java (test/LanTest.java). */
final class Lan {
    /** Порт программы NeoPos Offline (desktop/main.js) */
    static final int PORT = 4470;

    private Lan() {}

    /** Сети телефона: «192.168.1.» */
    static Set<String> networks() {
        Set<String> out = new LinkedHashSet<>();
        try {
            for (NetworkInterface n : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!n.isUp() || n.isLoopback()) continue;
                for (InetAddress a : Collections.list(n.getInetAddresses())) {
                    if (!(a instanceof Inet4Address) || !a.isSiteLocalAddress()) continue;
                    String ip = a.getHostAddress();
                    out.add(ip.substring(0, ip.lastIndexOf('.') + 1));
                }
            }
        } catch (Exception e) {
            // Сети нет — искать негде.
        }
        return out;
    }

    /** Адреса касс NeoPos: «http://192.168.1.5:4470» */
    static List<String> find(Set<String> networks, int port) {
        List<String> found = Collections.synchronizedList(new ArrayList<>());
        ExecutorService pool = Executors.newFixedThreadPool(64);
        for (String net : networks) {
            for (int i = 1; i < 255; i++) {
                String host = net + i;
                pool.execute(() -> {
                    try (Socket s = new Socket()) {
                        s.connect(new InetSocketAddress(host, port), 900);
                    } catch (Exception e) {
                        return;
                    }
                    String base = "http://" + host + ":" + port;
                    if (alive(base)) found.add(base);
                });
            }
        }
        pool.shutdown();
        try {
            pool.awaitTermination(20, TimeUnit.SECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        pool.shutdownNow();
        return new ArrayList<>(found);
    }

    /** По адресу отвечает сервер NeoPos */
    static boolean alive(String base) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(base + "/api/health").openConnection();
            c.setConnectTimeout(3000);
            c.setReadTimeout(3000);
            c.setInstanceFollowRedirects(false);
            if (c.getResponseCode() != 200) return false;
            byte[] buf = new byte[256];
            try (InputStream in = c.getInputStream()) {
                int n = in.read(buf);
                return n > 0 && new String(buf, 0, n, "UTF-8").contains("\"ok\":true");
            }
        } catch (Exception e) {
            return false;
        } finally {
            if (c != null) c.disconnect();
        }
    }
}
