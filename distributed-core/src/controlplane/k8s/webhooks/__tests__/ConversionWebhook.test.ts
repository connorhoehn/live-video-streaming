import { describe, test, expect } from '@jest/globals';
import { handleConvert, registerConverter, type ConversionReview } from '../ConversionWebhook';
import { IncomingMessage, ServerResponse } from 'http';
import { Readable } from 'stream';

// Test helper: creates a mock IncomingMessage from JSON body
function mockRequest(body: unknown): IncomingMessage {
  const readable = new Readable({
    read() {
      this.push(JSON.stringify(body));
      this.push(null);
    },
  });
  return readable as unknown as IncomingMessage;
}

// Test helper: creates a mock ServerResponse that captures written data
function mockResponse(): ServerResponse & { _body: string; _statusCode: number } {
  const chunks: string[] = [];
  const res = {
    _body: '',
    _statusCode: 200,
    writeHead(statusCode: number) {
      res._statusCode = statusCode;
    },
    end(chunk?: string) {
      if (chunk) chunks.push(chunk);
      res._body = chunks.join('');
    },
  } as unknown as ServerResponse & { _body: string; _statusCode: number };
  return res;
}

describe('ConversionWebhook', () => {
  test('handleConvert returns identity conversion for same-version objects', (done) => {
    const review: ConversionReview = {
      apiVersion: 'apiextensions.k8s.io/v1',
      kind: 'ConversionReview',
      request: {
        uid: 'req-123',
        desiredAPIVersion: 'distributed-core.dev/v1alpha1',
        objects: [
          {
            apiVersion: 'distributed-core.dev/v1alpha1',
            kind: 'Application',
            metadata: { name: 'test-app' },
            spec: { replicas: 3 },
          },
        ],
      },
    };

    const req = mockRequest(review);
    const res = mockResponse();

    handleConvert(req, res);

    req.on('end', () => {
      const response = JSON.parse(res._body) as ConversionReview;
      expect(response.response?.result.status).toBe('Success');
      expect(response.response?.convertedObjects).toHaveLength(1);
      expect((response.response?.convertedObjects[0] as { metadata: { name: string } }).metadata.name).toBe('test-app');
      expect(res._statusCode).toBe(200);
      done();
    });
  });

  test('handleConvert returns 400 for invalid JSON', (done) => {
    const readable = new Readable({
      read() {
        this.push('not valid json');
        this.push(null);
      },
    });
    const req = readable as unknown as IncomingMessage;
    const res = mockResponse();

    handleConvert(req, res);

    req.on('end', () => {
      expect(res._statusCode).toBe(400);
      const body = JSON.parse(res._body);
      expect(body.error).toContain('invalid JSON');
      done();
    });
  });

  test('handleConvert returns 400 when request is missing', (done) => {
    const review: ConversionReview = {
      apiVersion: 'apiextensions.k8s.io/v1',
      kind: 'ConversionReview',
    };

    const req = mockRequest(review);
    const res = mockResponse();

    handleConvert(req, res);

    req.on('end', () => {
      expect(res._statusCode).toBe(400);
      const body = JSON.parse(res._body);
      expect(body.error).toContain('request is missing');
      done();
    });
  });

  test('handleConvert converts multiple objects', (done) => {
    const review: ConversionReview = {
      apiVersion: 'apiextensions.k8s.io/v1',
      kind: 'ConversionReview',
      request: {
        uid: 'req-456',
        desiredAPIVersion: 'distributed-core.dev/v1alpha1',
        objects: [
          { apiVersion: 'distributed-core.dev/v1alpha1', kind: 'Application', metadata: { name: 'app1' } },
          { apiVersion: 'distributed-core.dev/v1alpha1', kind: 'Application', metadata: { name: 'app2' } },
        ],
      },
    };

    const req = mockRequest(review);
    const res = mockResponse();

    handleConvert(req, res);

    req.on('end', () => {
      const response = JSON.parse(res._body) as ConversionReview;
      expect(response.response?.convertedObjects).toHaveLength(2);
      done();
    });
  });

  test('registerConverter allows custom conversion logic', (done) => {
    registerConverter('v1alpha1', 'v1beta1', (obj) => {
      const o = obj as { spec?: { replicas?: number } };
      return {
        ...(typeof obj === 'object' && obj !== null ? obj : {}),
        spec: {
          ...o.spec,
          replicas: (o.spec?.replicas ?? 1) * 2,
        },
      };
    });

    const review: ConversionReview = {
      apiVersion: 'apiextensions.k8s.io/v1',
      kind: 'ConversionReview',
      request: {
        uid: 'req-789',
        desiredAPIVersion: 'distributed-core.dev/v1beta1',
        objects: [
          {
            apiVersion: 'distributed-core.dev/v1alpha1',
            kind: 'Application',
            metadata: { name: 'scale-app' },
            spec: { replicas: 3 },
          },
        ],
      },
    };

    const req = mockRequest(review);
    const res = mockResponse();

    handleConvert(req, res);

    req.on('end', () => {
      const response = JSON.parse(res._body) as ConversionReview;
      const converted = response.response?.convertedObjects[0] as { spec: { replicas: number } };
      expect(converted.spec.replicas).toBe(6);
      done();
    });
  });

  test('handleConvert preserves apiVersion group during conversion', (done) => {
    const review: ConversionReview = {
      apiVersion: 'apiextensions.k8s.io/v1',
      kind: 'ConversionReview',
      request: {
        uid: 'req-group',
        desiredAPIVersion: 'distributed-core.dev/v1alpha2',
        objects: [
          {
            apiVersion: 'distributed-core.dev/v1alpha1',
            kind: 'Workload',
            metadata: { name: 'wl1' },
          },
        ],
      },
    };

    const req = mockRequest(review);
    const res = mockResponse();

    handleConvert(req, res);

    req.on('end', () => {
      const response = JSON.parse(res._body) as ConversionReview;
      const converted = response.response?.convertedObjects[0] as { apiVersion: string };
      expect(converted.apiVersion).toBe('distributed-core.dev/v1alpha2');
      done();
    });
  });

  test('handleConvert returns Failure on conversion error', (done) => {
    registerConverter('v1alpha1', 'v1fail', () => {
      throw new Error('conversion failed');
    });

    const review: ConversionReview = {
      apiVersion: 'apiextensions.k8s.io/v1',
      kind: 'ConversionReview',
      request: {
        uid: 'req-fail',
        desiredAPIVersion: 'distributed-core.dev/v1fail',
        objects: [
          {
            apiVersion: 'distributed-core.dev/v1alpha1',
            kind: 'Test',
            metadata: { name: 'fail' },
          },
        ],
      },
    };

    const req = mockRequest(review);
    const res = mockResponse();

    handleConvert(req, res);

    req.on('end', () => {
      const response = JSON.parse(res._body) as ConversionReview;
      expect(response.response?.result.status).toBe('Failure');
      expect(response.response?.result.message).toContain('conversion failed');
      done();
    });
  });
});
