/*
 * JDK 17 source launcher for one approved, self-contained local Java program.
 * No remote agent, debug socket, expression interface, or attachment API.
 * The target executes with the launching user's rights. This is not a sandbox.
 */
package io.amadeus.development;

import java.io.ByteArrayOutputStream;
import java.io.OutputStream;
import java.io.PrintStream;
import java.io.Writer;
import java.lang.management.ManagementFactory;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.*;
import javax.tools.*;

public final class AmadeusProbe {
    private static final Set<String> KINDS = Set.of(
        "java.lang.AssertionError", "java.lang.ArithmeticException",
        "java.lang.IllegalArgumentException", "java.lang.IllegalStateException",
        "java.lang.NullPointerException", "java.lang.RuntimeException",
        "java.lang.ClassCastException", "java.lang.IndexOutOfBoundsException",
        "java.lang.ArrayIndexOutOfBoundsException", "java.lang.NumberFormatException",
        "java.lang.UnsupportedOperationException", "java.lang.StackOverflowError");
    private final PrintStream output = System.out;
    private final Thread owner = Thread.currentThread();
    private final Map<String, ByteArrayOutputStream> compiled = new HashMap<>();
    private final Map<Integer, Integer> lines = new HashMap<>();
    private final List<Integer> frames = new ArrayList<>();
    private final java.lang.management.MemoryMXBean memory = ManagementFactory.getMemoryMXBean();
    private long started, cpuStart, peak;
    private boolean truncated;
    private String fileName, kind;

    private static long cpu() {
        var os = ManagementFactory.getOperatingSystemMXBean();
        if (os instanceof com.sun.management.OperatingSystemMXBean process)
            return Math.max(0, process.getProcessCpuTime());
        return 0;
    }

    private void begin() {
        started = System.nanoTime();
        cpuStart = cpu();
        peak = memory.getHeapMemoryUsage().getUsed();
    }

    private Path entry(String[] args) throws Exception {
        if (args.length != 2 || !args[1].equals("0")) return null;
        var file = Path.of(args[0]);
        if (!file.isAbsolute() || !file.getFileName().toString().endsWith(".java")
                || !Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS)
                || !file.equals(file.toRealPath())
                || !file.startsWith(Path.of("").toRealPath())) return null;
        fileName = file.getFileName().toString();
        return file;
    }

    // Bytecode stays in memory. The private, empty search path prevents javac
    // from compiling adjacent source or resolving ambient project dependencies.
    private boolean compile(Path file) throws Exception {
        var compiler = ToolProvider.getSystemJavaCompiler();
        if (compiler == null) throw new IllegalStateException();
        DiagnosticListener<JavaFileObject> diagnostics = d -> {
            if (d.getKind() == Diagnostic.Kind.ERROR && frames.isEmpty()
                    && d.getLineNumber() > 0 && d.getLineNumber() <= Integer.MAX_VALUE)
                frames.add((int)d.getLineNumber());
        };
        var empty = Files.createTempDirectory("amadeus-source-");
        try (var standard = compiler.getStandardFileManager(diagnostics, Locale.ROOT, StandardCharsets.UTF_8)) {
            var manager = new ForwardingJavaFileManager<StandardJavaFileManager>(standard) {
                @Override public JavaFileObject getJavaFileForOutput(
                        Location loc, String name, JavaFileObject.Kind type, FileObject sibling) {
                    if (type != JavaFileObject.Kind.CLASS) throw new IllegalArgumentException();
                    return new SimpleJavaFileObject(
                            URI.create("memory:///" + name.replace('.', '/') + ".class"), type) {
                        @Override public OutputStream openOutputStream() {
                            var data = new ByteArrayOutputStream();
                            compiled.put(name, data);
                            return data;
                        }
                    };
                }
            };
            var options = List.of("--release", "17", "-proc:none", "-implicit:none",
                "-encoding", "UTF-8", "-g:lines,source", "-classpath", empty.toString(),
                "-sourcepath", empty.toString(), "-processorpath", empty.toString(),
                "-d", empty.toString());
            return compiler.getTask(Writer.nullWriter(), manager, diagnostics, options, null,
                standard.getJavaFileObjectsFromPaths(List.of(file))).call();
        } finally {
            Files.delete(empty);
        }
    }

    private Method findMain() throws Exception {
        var loader = new ClassLoader(ClassLoader.getPlatformClassLoader()) {
            @Override protected Class<?> findClass(String name) throws ClassNotFoundException {
                var data = compiled.get(name);
                if (data == null) throw new ClassNotFoundException();
                var bytes = data.toByteArray();
                return defineClass(name, bytes, 0, bytes.length);
            }
        };
        String expected = fileName.substring(0, fileName.length() - 5);
        var target = compiled.keySet().stream()
            .filter(s -> s.equals(expected) || s.endsWith("." + expected))
            .findFirst().orElseThrow();
        var main = loader.loadClass(target).getDeclaredMethod("main", String[].class);
        if (!Modifier.isStatic(main.getModifiers()) || !Modifier.isPublic(main.getModifiers())
                || main.getReturnType() != void.class || !main.canAccess(null))
            throw new NoSuchMethodException();
        owner.setContextClassLoader(loader);
        return main;
    }

    private boolean matches(StackTraceElement e) {
        return fileName != null && fileName.equals(e.getFileName()) && compiled.containsKey(e.getClassName())
            && e.getLineNumber() > 0;
    }

    // Only the main thread of this invocation. A hot line is a sampled stack
    // location, not a breakpoint count or evidence of completed work.
    private void sample() {
        try {
            for (int n = 0; n < 20000; n++) {
                Thread.sleep(15);
                peak = Math.max(peak, memory.getHeapMemoryUsage().getUsed());
                for (var frame : owner.getStackTrace()) {
                    if (!matches(frame)) continue;
                    int line = frame.getLineNumber();
                    if (lines.size() < 512 || lines.containsKey(line)) lines.merge(line, 1, Integer::sum);
                    else truncated = true;
                    break;
                }
            }
            truncated = true;
        } catch (InterruptedException end) {
            // Normal end of main.
        }
    }

    private void run(Method main) throws Exception {
        begin();
        var sampler = new Thread(this::sample, "amadeus-line-sampler");
        sampler.setDaemon(true);
        sampler.start();
        try {
            main.invoke(null, (Object)new String[0]);
        } finally {
            sampler.interrupt();
            sampler.join();
        }
    }

    private int finish(int code) {
        long elapsed = (System.nanoTime() - started) / 1_000_000;
        long used = Math.max(0, cpu() - cpuStart) / 1_000_000;
        long bytes = Math.max(peak, memory.getHeapMemoryUsage().getUsed());
        String status = code == 0 ? "ok" : code == 2 ? "invalid" : "error";
        String error = kind == null ? "" : "{\"kind\":\"" + kind + "\",\"line\":"
            + (frames.isEmpty() ? 0 : frames.get(0)) + ",\"frames\":" + frames + "}";
        var hot = new StringJoiner(",");
        lines.entrySet().stream().sorted(
                Map.Entry.<Integer, Integer>comparingByValue().reversed()
                    .thenComparing(Map.Entry.comparingByKey()))
            .limit(8).forEach(e -> hot.add("{\"line\":" + e.getKey() + ",\"count\":" + e.getValue() + "}"));
        output.println("\nAMADEUS_PROBE={\"version\":1,\"runtime\":\"java\",\"status\":\"" + status
            + "\",\"exitCode\":" + code + ",\"elapsedMs\":" + elapsed + ",\"cpuMs\":" + used
            + ",\"peakBytes\":" + bytes + ",\"memoryKind\":\"heapSample\",\"hits\":[],\"exceptions\":["
            + error + "],\"hotLines\":[" + hot + "],\"truncated\":" + (truncated || lines.size() > 8) + "}");
        return code;
    }

    private int launch(String[] args) {
        begin();
        String phase = "CompileError";
        try {
            var file = entry(args);
            if (file == null) return finish(2);
            if (!compile(file)) {
                kind = phase;
                return finish(1);
            }
            phase = "MainMethodError";
            Method main = findMain();
            phase = "Exception";
            run(main);
            return finish(0);
        } catch (Throwable failure) {
            var cause = failure instanceof InvocationTargetException invocation
                ? invocation.getCause() : failure;
            String type = cause.getClass().getName();
            kind = KINDS.contains(type) ? type.substring(type.lastIndexOf('.') + 1) : phase;
            for (var frame : cause.getStackTrace()) {
                if (frames.size() == 5) break;
                if (matches(frame)) frames.add(frame.getLineNumber());
            }
            return finish(1);
        }
    }

    public static void main(String[] args) {
        int result = new AmadeusProbe().launch(args);
        if (result != 0) System.exit(result);
    }
}
