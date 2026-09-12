const test = require('node:test');
const assert = require('node:assert/strict');

test('SACRA Backend Architecture & Models Test Suite', async (t) => {
  await t.test('Database configuration exports sequelize instance', () => {
    const { sequelize, connectDB } = require('../config/db');
    assert.ok(sequelize, 'Sequelize instance should be defined');
    assert.strictEqual(typeof connectDB, 'function', 'connectDB should be a function');
  });

  await t.test('All models are registered with valid definitions', () => {
    const models = [
      { name: 'User', model: require('../models/User') },
      { name: 'News', model: require('../models/News') },
      { name: 'Event', model: require('../models/Event') },
      { name: 'Gallery', model: require('../models/Gallery').Gallery },
      { name: 'Album', model: require('../models/Gallery').Album },
      { name: 'Video', model: require('../models/Video') },
      { name: 'Research', model: require('../models/Research') },
      { name: 'Contact', model: require('../models/Contact') }
    ];

    models.forEach(({ name, model }) => {
      assert.ok(model, `${name} model should be exported`);
      assert.ok(model.name, `${name} model should have a name`);
    });
  });

  await t.test('All express route modules export valid router functions', () => {
    const routes = [
      { name: 'authRoutes', route: require('../routes/authRoutes') },
      { name: 'newsRoutes', route: require('../routes/newsRoutes') },
      { name: 'eventRoutes', route: require('../routes/eventRoutes') },
      { name: 'galleryRoutes', route: require('../routes/galleryRoutes') },
      { name: 'videoRoutes', route: require('../routes/videoRoutes') },
      { name: 'researchRoutes', route: require('../routes/researchRoutes') },
      { name: 'memberRoutes', route: require('../routes/memberRoutes') },
      { name: 'contactRoutes', route: require('../routes/contactRoutes') }
    ];

    routes.forEach(({ name, route }) => {
      assert.strictEqual(typeof route, 'function', `${name} should export an Express router`);
    });
  });

  await t.test('Global errorHandler handles errors and sets JSON format', () => {
    const errorHandler = require('../middleware/errorHandler');
    assert.strictEqual(typeof errorHandler, 'function');

    let statusCodeSet = 200;
    let jsonOutput = null;

    const mockReq = {};
    const mockRes = {
      statusCode: 200,
      status(code) {
        statusCodeSet = code;
        return this;
      },
      json(data) {
        jsonOutput = data;
        return this;
      }
    };

    const mockErr = new Error('Test API error');
    errorHandler(mockErr, mockReq, mockRes, () => {});

    assert.strictEqual(statusCodeSet, 500);
    assert.strictEqual(jsonOutput.message, 'Test API error');
  });
});
