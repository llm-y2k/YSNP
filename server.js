/**
 * server.js — YSNP 后端主入口
 * 职责：初始化适配器、执行数据库迁移、加载凭据种子、挂载中间件与 REST API、启动 Express 服务。
 */
const express = require('express');
const path = require('path');
const { createAdapter } = require('./src/db/adapter');
const { migrate } = require('./src/db/migrate');
const { seedCredentials } = require('./src/db/seed');
const { verifyJwt } = require('./src/middleware/auth');
const { createAuthRouter } = require('./src/routes/auth');
const { createExamsRouter } = require('./src/routes/exams');
const { createScansRouter } = require('./src/routes/scans');
const { createAttemptsRouter } = require('./src/routes/attempts');
const { createSheetsRouter } = require('./src/routes/sheets');
const { createStatisticsRouter } = require('./src/routes/statistics');
const { createSettingsRouter } = require('./src/routes/settings');
const { createAuditRouter } = require('./src/routes/audit');
const { createTemplatesRouter } = require('./src/routes/templates');
const { createAdminRouter } = require('./src/routes/admin');
const { createSetupRouter } = require('./src/routes/setup');

async function startServer() {
  const PORT = process.env.PORT || 3000;
  const app = express();

  // 落盘一律 PNG 无损，单卡请求体（原图+裁切图+切图 base64）比 JPEG 时代大 5 倍以上
  app.use(express.json({ limit: '120mb' }));
  app.use(express.urlencoded({ extended: true, limit: '120mb' }));

  // 1. 初始化双驱动数据库适配器
  console.log(`[server] 正在初始化数据库适配器 (DB_DRIVER=${process.env.DB_DRIVER || 'sqlite'})...`);
  const adapter = await createAdapter();

  // 2. 执行数据库迁移
  await migrate(adapter);

  // 3. 加载初始凭据种子
  await seedCredentials(adapter);

  // 4. 挂载静态文件
  app.use(express.static(path.join(__dirname, 'prototype')));
  app.use('/docs', express.static(path.join(__dirname, 'docs')));

  // 4.1 首启引导：库内还没有平台管理员时开放，用于创建首个学校与平台管理员。
  //     必须挂在鉴权中间件之前（此时无人可登录）；闸门由数据库状态判定，初始化完成即永久关闭。
  app.get('/setup', (req, res) => {
    res.sendFile(path.join(__dirname, 'prototype', 'setup-ui.html'));
  });
  app.use('/api/setup', createSetupRouter(adapter));

  // 5. 健康检查
  app.get('/healthz', async (req, res) => {
    try {
      await adapter.one('SELECT 1');
      res.json({
        status: 'healthy',
        driver: adapter.dialect,
        time: new Date().toISOString(),
      });
    } catch (err) {
      res.status(500).json({ status: 'unhealthy', error: err.message });
    }
  });

  app.get('/readyz', (req, res) => {
    res.json({ status: 'ready', model: 'qwen-vl-max', channel: 'multimodal' });
  });

  // 5.1 项目版本号：供前端底栏展示，读取 package.json
  const pkg = require('./package.json');
  app.get('/api/version', (req, res) => {
    res.json({ version: pkg.version });
  });

  // 6. API 路由前缀与鉴权中间件
  const authMiddleware = (req, res, next) => {
    if (
      req.path.startsWith('/api/auth/login') ||
      req.path === '/healthz' ||
      req.path === '/readyz' ||
      req.path === '/api/version' ||
      (req.method === 'GET' && (req.path === '/' || req.path === '/admin' || req.path.endsWith('.html') || req.path.startsWith('/docs/')))
    ) {
      return next();
    }

    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: '未提供认证 Token，请先登录' });
    }
    const token = authHeader.split(' ')[1];
    const payload = verifyJwt(token);
    if (!payload) {
      return res.status(401).json({ error: 'Token 无效或已过期' });
    }

    req.teacherId = payload.teacherId;
    req.schoolId = payload.schoolId;
    req.teacherRole = payload.role;
    req.teacherName = payload.name;
    req.platformAdmin = payload.platformAdmin === true;
    next();
  };

  app.use(authMiddleware);

  // 7. 挂载业务路由
  app.use('/api/auth', createAuthRouter(adapter));
  app.use('/api/exams', createExamsRouter(adapter));
  app.use('/api/scans', createScansRouter(adapter));
  app.use('/api/attempts', createAttemptsRouter(adapter));
  app.use('/api/sheets', createSheetsRouter(adapter));
  app.use('/api/statistics', createStatisticsRouter(adapter));
  app.use('/api/settings', createSettingsRouter(adapter));
  app.use('/api/audit', createAuditRouter(adapter));
  app.use('/api/templates', createTemplatesRouter(adapter));
  app.use('/api/admin', createAdminRouter(adapter));

  // 首页重定向到原型 UI
  app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'prototype', 'ysnp-ui.html'));
  });

  // 后台管理界面（静态 HTML 公开可达，数据接口由 requireAdmin 守卫；非 admin 由前端渲染 403）
  app.get('/admin', (req, res) => {
    res.sendFile(path.join(__dirname, 'prototype', 'admin-ui.html'));
  });

  app.listen(PORT, () => {
    console.log(`\n========================================`);
    console.log(`🚀 YSNP 阅卷助理（you shall not pass）后端已启动！`);
    console.log(`👉 访问地址: http://localhost:${PORT}`);
    console.log(`👉 数据库驱动: ${adapter.dialect}`);
    console.log(`========================================\n`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start YSNP server:', err);
  process.exit(1);
});
