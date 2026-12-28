// 线路检查要照着本机登记的启动入口做副本，只有它拿得到本机的账号名单、线路和入口（见 ../test/setup.mjs）。要排在 env.mjs 前面导入。
process.env.SCHED_TEST_LOCAL = '1';
