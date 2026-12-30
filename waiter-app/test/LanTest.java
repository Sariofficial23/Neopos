package uz.neopos.waiter;

import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.util.List;
import java.util.Set;

/** Поиск кассы: настоящая сеть этого компьютера, временный сервер. Запуск: node waiter-app/test/run.mjs */
public class LanTest {
    static int failed;

    static void ok(String name, boolean cond) {
        if (!cond) failed++;
        System.out.println((cond ? "PASS  " : "FAIL  ") + name);
    }

    static HttpServer server(int port, String body) throws Exception {
        HttpServer s = HttpServer.create(new InetSocketAddress("0.0.0.0", port), 0);
        s.createContext("/api/health", x -> {
            byte[] b = body.getBytes("UTF-8");
            x.sendResponseHeaders(200, b.length);
            x.getResponseBody().write(b);
            x.close();
        });
        s.start();
        return s;
    }

    public static void main(String[] a) throws Exception {
        Set<String> nets = Lan.networks();
        ok("local networks found: " + nets.size(), !nets.isEmpty());
        HttpServer kassa = server(4497, "{\"ok\":true,\"commit\":null}");
        HttpServer other = server(4498, "<html>router</html>");
        long at = System.currentTimeMillis();
        List<String> found = Lan.find(nets, 4497);
        ok("kassa found in " + (System.currentTimeMillis() - at) + " ms", !found.isEmpty() && found.get(0).endsWith(":4497"));
        ok("found kassa answers", !found.isEmpty() && Lan.alive(found.get(0)));
        ok("other device is not a kassa", Lan.find(nets, 4498).isEmpty());
        kassa.stop(0);
        other.stop(0);
        ok("switched off kassa is not alive", !Lan.alive("http://127.0.0.1:4497"));
        System.exit(failed == 0 ? 0 : 1);
    }
}
