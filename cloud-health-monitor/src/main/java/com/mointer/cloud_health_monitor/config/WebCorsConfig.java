package com.mointer.cloud_health_monitor.config;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.servlet.config.annotation.CorsRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

import java.util.Arrays;

/**
 * Global CORS configuration supporting Vercel production UI, Render origin, and localhost development.
 * Uses explicit origin patterns with allowCredentials(false) so wildcard origins are never combined with credentials.
 */
@Configuration
public class WebCorsConfig implements WebMvcConfigurer {

    @Value("${cors.allowed-origins:https://cloud-health-monitor-ui.vercel.app,https://*.vercel.app,https://cloud-health-monitor-backend.onrender.com,http://localhost:3000,http://localhost:5173,http://localhost:8080,http://localhost:8081,http://localhost:30081}")
    private String allowedOrigins;

    @Override
    public void addCorsMappings(CorsRegistry registry) {
        String[] patterns = Arrays.stream(allowedOrigins.split(","))
                .map(String::trim)
                .filter(s -> !s.isEmpty())
                .toArray(String[]::new);

        if (patterns.length == 0) {
            patterns = new String[]{
                    "https://cloud-health-monitor-ui.vercel.app",
                    "http://localhost:3000",
                    "http://localhost:5173",
                    "http://localhost:8081"
            };
        }

        registry.addMapping("/**")
                .allowedOriginPatterns(patterns)
                .allowedMethods("GET", "POST", "PUT", "DELETE", "OPTIONS", "HEAD", "PATCH")
                .allowedHeaders("Content-Type", "Authorization", "Accept", "Origin", "X-Requested-With")
                .allowCredentials(false)
                .maxAge(3600);
    }
}
