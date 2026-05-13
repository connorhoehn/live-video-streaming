// src/registry/crd-schemas.ts
// AUTO-GENERATED — do not edit by hand.
// Regenerate with: npx tsx scripts/gen-crd-schemas.ts
// Source of truth: helm/distributed-core-crds/templates/

export type CrdKind =
  | 'Alert'
  | 'AlertRule'
  | 'AnomalyRule'
  | 'Application'
  | 'Policy'
  | 'PolicyExecution'
  | 'ResourceClaim'
  | 'Runbook'
  | 'RunbookExecution'
  | 'ScalingPolicy'
  | 'Workload';

export const CRD_SCHEMAS: Record<CrdKind, unknown> = {
  Alert: {
    "type": "object",
    "required": [
      "spec"
    ],
    "properties": {
      "apiVersion": {
        "type": "string"
      },
      "kind": {
        "type": "string"
      },
      "metadata": {
        "type": "object"
      },
      "spec": {
        "type": "object",
        "required": [
          "alertRuleRef",
          "severity"
        ],
        "properties": {
          "alertRuleRef": {
            "type": "object",
            "required": [
              "name"
            ],
            "description": "AlertRule that generated this Alert.",
            "properties": {
              "name": {
                "type": "string"
              },
              "namespace": {
                "type": "string"
              }
            }
          },
          "severity": {
            "type": "string",
            "enum": [
              "info",
              "warning",
              "critical"
            ],
            "description": "Severity copied from the AlertRule at fire time."
          },
          "summary": {
            "type": "string",
            "description": "Human-readable summary copied from the AlertRule."
          },
          "metricValue": {
            "type": "number",
            "description": "Metric value at the time the alert fired."
          },
          "silenced": {
            "type": "boolean",
            "default": false,
            "description": "When true, notifications are suppressed but the alert is retained."
          },
          "silencedUntil": {
            "type": "string",
            "format": "date-time",
            "description": "ISO-8601 timestamp; silenced flag is auto-cleared after this time."
          },
          "acknowledgedBy": {
            "type": "string",
            "description": "Identity of the user or service account that acknowledged this alert."
          },
          "acknowledgedAt": {
            "type": "string",
            "format": "date-time"
          }
        }
      },
      "status": {
        "type": "object",
        "properties": {
          "state": {
            "type": "string",
            "enum": [
              "Firing",
              "Resolved",
              "Silenced",
              "Acknowledged"
            ]
          },
          "firedAt": {
            "type": "string",
            "format": "date-time"
          },
          "resolvedAt": {
            "type": "string",
            "format": "date-time"
          },
          "conditions": {
            "type": "array",
            "items": {
              "type": "object",
              "required": [
                "type",
                "status",
                "reason",
                "message",
                "lastTransitionTime"
              ],
              "properties": {
                "type": {
                  "type": "string"
                },
                "status": {
                  "type": "string",
                  "enum": [
                    true,
                    false,
                    "Unknown"
                  ]
                },
                "reason": {
                  "type": "string"
                },
                "message": {
                  "type": "string"
                },
                "lastTransitionTime": {
                  "type": "string",
                  "format": "date-time"
                }
              }
            }
          }
        }
      }
    }
  },
  AlertRule: {
    "type": "object",
    "required": [
      "spec"
    ],
    "properties": {
      "apiVersion": {
        "type": "string"
      },
      "kind": {
        "type": "string"
      },
      "metadata": {
        "type": "object"
      },
      "spec": {
        "type": "object",
        "required": [
          "metric",
          "operator",
          "threshold"
        ],
        "properties": {
          "metric": {
            "type": "string",
            "description": "Prometheus metric name or PromQL expression to evaluate."
          },
          "operator": {
            "type": "string",
            "enum": [
              ">",
              ">=",
              "<",
              "<=",
              "==",
              "!="
            ],
            "description": "Comparison operator applied to the metric value vs threshold."
          },
          "threshold": {
            "type": "number",
            "description": "Numeric threshold value for the comparison."
          },
          "duration": {
            "type": "string",
            "description": "How long the condition must be true before firing, e.g. '5m'. Default: immediate.",
            "default": "0s"
          },
          "severity": {
            "type": "string",
            "enum": [
              "info",
              "warning",
              "critical"
            ],
            "default": "warning",
            "description": "Alert severity label propagated to fired Alert objects."
          },
          "summary": {
            "type": "string",
            "description": "Human-readable summary of what the alert means."
          },
          "runbookRef": {
            "type": "object",
            "description": "Optional Runbook to execute automatically when the alert fires.",
            "properties": {
              "name": {
                "type": "string"
              },
              "namespace": {
                "type": "string"
              }
            }
          }
        }
      },
      "status": {
        "type": "object",
        "properties": {
          "state": {
            "type": "string",
            "enum": [
              "Inactive",
              "Pending",
              "Firing",
              "Unknown"
            ]
          },
          "lastEvaluatedAt": {
            "type": "string",
            "format": "date-time"
          },
          "lastFiredAt": {
            "type": "string",
            "format": "date-time"
          },
          "observedGeneration": {
            "type": "integer"
          },
          "conditions": {
            "type": "array",
            "items": {
              "type": "object",
              "required": [
                "type",
                "status",
                "reason",
                "message",
                "lastTransitionTime"
              ],
              "properties": {
                "type": {
                  "type": "string"
                },
                "status": {
                  "type": "string",
                  "enum": [
                    true,
                    false,
                    "Unknown"
                  ]
                },
                "reason": {
                  "type": "string"
                },
                "message": {
                  "type": "string"
                },
                "lastTransitionTime": {
                  "type": "string",
                  "format": "date-time"
                }
              }
            }
          }
        }
      }
    }
  },
  AnomalyRule: {
    "type": "object",
    "required": [
      "spec"
    ],
    "properties": {
      "apiVersion": {
        "type": "string"
      },
      "kind": {
        "type": "string"
      },
      "metadata": {
        "type": "object"
      },
      "spec": {
        "type": "object",
        "required": [
          "metricSelector",
          "algorithm",
          "window"
        ],
        "properties": {
          "metricSelector": {
            "type": "object",
            "description": "Selects the metric(s) to monitor for anomalies.",
            "required": [
              "metric"
            ],
            "properties": {
              "metric": {
                "type": "string",
                "description": "Prometheus metric name or PromQL expression."
              },
              "labels": {
                "type": "object",
                "additionalProperties": {
                  "type": "string"
                },
                "description": "Label matchers to narrow the metric set."
              }
            }
          },
          "algorithm": {
            "type": "string",
            "enum": [
              "zscore",
              "ewma",
              "iqr"
            ],
            "description": "Statistical algorithm used to detect anomalies:\n- zscore: number of standard deviations from mean (triggers when abs(z) > minZScore)\n- ewma: exponentially weighted moving average; detects level shifts\n- iqr: interquartile range; triggers when value is outside [Q1 - k*IQR, Q3 + k*IQR]\n"
          },
          "window": {
            "type": "string",
            "description": "Lookback window for computing the baseline statistic, e.g. '10m', '1h'."
          },
          "minZScore": {
            "type": "number",
            "minimum": 0,
            "default": 3,
            "description": "Z-score threshold for zscore algorithm. Ignored by ewma/iqr."
          },
          "iqrMultiplier": {
            "type": "number",
            "minimum": 0,
            "default": 1.5,
            "description": "IQR fence multiplier (k) for iqr algorithm. Classic Tukey fence = 1.5."
          },
          "severity": {
            "type": "string",
            "enum": [
              "info",
              "warning",
              "critical"
            ],
            "default": "warning"
          },
          "summary": {
            "type": "string",
            "description": "Human-readable summary propagated to fired Event."
          }
        }
      },
      "status": {
        "type": "object",
        "properties": {
          "state": {
            "type": "string",
            "enum": [
              "Inactive",
              "Detecting",
              "AnomalyDetected",
              "Unknown"
            ]
          },
          "lastEvaluatedAt": {
            "type": "string",
            "format": "date-time"
          },
          "lastAnomalyAt": {
            "type": "string",
            "format": "date-time"
          },
          "observedGeneration": {
            "type": "integer"
          },
          "conditions": {
            "type": "array",
            "items": {
              "type": "object",
              "required": [
                "type",
                "status",
                "reason",
                "message",
                "lastTransitionTime"
              ],
              "properties": {
                "type": {
                  "type": "string"
                },
                "status": {
                  "type": "string",
                  "enum": [
                    true,
                    false,
                    "Unknown"
                  ]
                },
                "reason": {
                  "type": "string"
                },
                "message": {
                  "type": "string"
                },
                "lastTransitionTime": {
                  "type": "string",
                  "format": "date-time"
                }
              }
            }
          }
        }
      }
    }
  },
  Application: {
    "type": "object",
    "required": [
      "spec"
    ],
    "properties": {
      "apiVersion": {
        "type": "string"
      },
      "kind": {
        "type": "string"
      },
      "metadata": {
        "type": "object"
      },
      "spec": {
        "type": "object",
        "required": [
          "environment",
          "owner"
        ],
        "properties": {
          "description": {
            "type": "string",
            "description": "Human-readable description of this application."
          },
          "environment": {
            "type": "string",
            "enum": [
              "development",
              "staging",
              "production"
            ],
            "description": "Deployment environment."
          },
          "owner": {
            "type": "string",
            "description": "Team or individual responsible for this application."
          },
          "namespaceSelector": {
            "type": "object",
            "description": "Label selector for namespaces that belong to this application.",
            "properties": {
              "matchLabels": {
                "type": "object",
                "additionalProperties": {
                  "type": "string"
                }
              },
              "matchExpressions": {
                "type": "array",
                "items": {
                  "type": "object",
                  "required": [
                    "key",
                    "operator"
                  ],
                  "properties": {
                    "key": {
                      "type": "string"
                    },
                    "operator": {
                      "type": "string",
                      "enum": [
                        "In",
                        "NotIn",
                        "Exists",
                        "DoesNotExist"
                      ]
                    },
                    "values": {
                      "type": "array",
                      "items": {
                        "type": "string"
                      }
                    }
                  }
                }
              }
            }
          }
        }
      },
      "status": {
        "type": "object",
        "properties": {
          "phase": {
            "type": "string",
            "enum": [
              "Pending",
              "Provisioning",
              "Ready",
              "Failed",
              "Terminating"
            ]
          },
          "observedGeneration": {
            "type": "integer"
          },
          "workloadCount": {
            "type": "integer",
            "minimum": 0,
            "description": "Number of Workload CRs referencing this Application."
          },
          "resourceClaimCount": {
            "type": "integer",
            "minimum": 0,
            "description": "Number of ResourceClaim CRs in this Application's namespaces."
          },
          "conditions": {
            "type": "array",
            "items": {
              "type": "object",
              "required": [
                "type",
                "status",
                "reason",
                "message",
                "lastTransitionTime"
              ],
              "properties": {
                "type": {
                  "type": "string"
                },
                "status": {
                  "type": "string",
                  "enum": [
                    true,
                    false,
                    "Unknown"
                  ]
                },
                "reason": {
                  "type": "string"
                },
                "message": {
                  "type": "string"
                },
                "lastTransitionTime": {
                  "type": "string",
                  "format": "date-time"
                },
                "observedGeneration": {
                  "type": "integer"
                }
              }
            }
          }
        }
      }
    }
  },
  Policy: {
    "type": "object",
    "required": [
      "spec"
    ],
    "properties": {
      "apiVersion": {
        "type": "string"
      },
      "kind": {
        "type": "string"
      },
      "metadata": {
        "type": "object"
      },
      "spec": {
        "type": "object",
        "required": [
          "metric",
          "operator",
          "threshold",
          "action"
        ],
        "properties": {
          "metric": {
            "type": "string",
            "description": "Prometheus metric name or PromQL expression to evaluate."
          },
          "operator": {
            "type": "string",
            "enum": [
              ">",
              ">=",
              "<",
              "<=",
              "==",
              "!="
            ],
            "description": "Comparison operator applied to the metric value vs threshold."
          },
          "threshold": {
            "type": "number",
            "description": "Numeric threshold that triggers the policy action."
          },
          "duration": {
            "type": "string",
            "description": "How long the condition must be true before the policy fires. Default: immediate.",
            "default": "0s"
          },
          "action": {
            "type": "string",
            "description": "Action to take when policy fires. Supported: scale-up, scale-down, restart, runbook/<name>."
          },
          "actionParams": {
            "type": "object",
            "description": "Additional parameters for the action (e.g. replicas delta for scale).",
            "x-kubernetes-preserve-unknown-fields": true
          },
          "alertRuleRef": {
            "type": "object",
            "description": "Optional AlertRule that gates this policy (policy only fires when alert is Firing).",
            "properties": {
              "name": {
                "type": "string"
              },
              "namespace": {
                "type": "string"
              }
            }
          }
        }
      },
      "status": {
        "type": "object",
        "properties": {
          "observedGeneration": {
            "type": "integer"
          },
          "lastFiredAt": {
            "type": "string",
            "format": "date-time"
          },
          "conditions": {
            "type": "array",
            "items": {
              "type": "object",
              "required": [
                "type",
                "status",
                "reason",
                "message",
                "lastTransitionTime"
              ],
              "properties": {
                "type": {
                  "type": "string"
                },
                "status": {
                  "type": "string",
                  "enum": [
                    true,
                    false,
                    "Unknown"
                  ]
                },
                "reason": {
                  "type": "string"
                },
                "message": {
                  "type": "string"
                },
                "lastTransitionTime": {
                  "type": "string",
                  "format": "date-time"
                }
              }
            }
          }
        }
      }
    }
  },
  PolicyExecution: {
    "type": "object",
    "required": [
      "spec"
    ],
    "properties": {
      "apiVersion": {
        "type": "string"
      },
      "kind": {
        "type": "string"
      },
      "metadata": {
        "type": "object"
      },
      "spec": {
        "type": "object",
        "required": [
          "policyRef",
          "trigger"
        ],
        "properties": {
          "policyRef": {
            "type": "object",
            "required": [
              "name"
            ],
            "description": "Reference to the Policy that fired.",
            "properties": {
              "name": {
                "type": "string"
              },
              "namespace": {
                "type": "string"
              }
            }
          },
          "trigger": {
            "type": "string",
            "description": "Event that triggered execution: metric name, alert reason, or manual."
          },
          "metricValue": {
            "type": "number",
            "description": "Metric value at time of firing."
          },
          "threshold": {
            "type": "number",
            "description": "Threshold value from the Policy spec at time of firing."
          },
          "action": {
            "type": "string",
            "description": "Action taken as recorded at execution time."
          },
          "context": {
            "type": "object",
            "description": "Arbitrary key-value context captured when the policy fired.",
            "x-kubernetes-preserve-unknown-fields": true
          }
        }
      },
      "status": {
        "type": "object",
        "properties": {
          "phase": {
            "type": "string",
            "enum": [
              "Pending",
              "Running",
              "Succeeded",
              "Failed"
            ]
          },
          "startTime": {
            "type": "string",
            "format": "date-time"
          },
          "completionTime": {
            "type": "string",
            "format": "date-time"
          },
          "message": {
            "type": "string"
          },
          "conditions": {
            "type": "array",
            "items": {
              "type": "object",
              "required": [
                "type",
                "status",
                "reason",
                "message",
                "lastTransitionTime"
              ],
              "properties": {
                "type": {
                  "type": "string"
                },
                "status": {
                  "type": "string",
                  "enum": [
                    true,
                    false,
                    "Unknown"
                  ]
                },
                "reason": {
                  "type": "string"
                },
                "message": {
                  "type": "string"
                },
                "lastTransitionTime": {
                  "type": "string",
                  "format": "date-time"
                }
              }
            }
          }
        }
      }
    }
  },
  ResourceClaim: {
    "type": "object",
    "required": [
      "spec"
    ],
    "properties": {
      "apiVersion": {
        "type": "string"
      },
      "kind": {
        "type": "string"
      },
      "metadata": {
        "type": "object"
      },
      "spec": {
        "type": "object",
        "required": [
          "kind"
        ],
        "x-kubernetes-validations": [
          {
            "rule": "!has(oldSelf.kind) || self.kind == oldSelf.kind",
            "message": "spec.kind is immutable",
            "reason": "FieldValueForbidden"
          },
          {
            "rule": "!has(self.consumers) || self.consumers.all(c,\n  has(c.serviceAccountName) && c.serviceAccountName != '')\n",
            "message": "each consumer must specify a non-empty serviceAccountName",
            "reason": "FieldValueRequired"
          }
        ],
        "properties": {
          "kind": {
            "type": "string",
            "enum": [
              "redis",
              "postgres",
              "sqs",
              "kafka"
            ],
            "description": "Type of managed resource. Immutable after creation."
          },
          "size": {
            "type": "string",
            "enum": [
              "small",
              "medium",
              "large"
            ],
            "default": "small",
            "description": "Resource size tier:\n- small:  256 MiB RAM, 1 Gi storage (dev / test)\n- medium: 1 Gi RAM, 10 Gi storage (staging)\n- large:  4 Gi RAM, 50 Gi storage (production)\n"
          },
          "consumers": {
            "type": "array",
            "description": "ServiceAccounts that are allowed to use this resource.\nAll consumers must reside in the same namespace as the ResourceClaim.\n",
            "items": {
              "type": "object",
              "required": [
                "serviceAccountName"
              ],
              "properties": {
                "serviceAccountName": {
                  "type": "string",
                  "minLength": 1,
                  "description": "Name of the ServiceAccount in the same namespace."
                },
                "namespace": {
                  "type": "string",
                  "description": "Must equal the ResourceClaim's own namespace (same-namespace rule). Defaults to the ResourceClaim namespace when omitted.\n"
                }
              },
              "x-kubernetes-validations": [
                {
                  "rule": "!has(self.namespace) || self.namespace == ''",
                  "message": "consumer.namespace is not allowed; consumers must be in the same namespace as the ResourceClaim",
                  "reason": "FieldValueForbidden"
                }
              ]
            }
          },
          "workload": {
            "type": "string",
            "description": "Name of the owning Workload CR (legacy field; prefer consumers[])."
          }
        }
      },
      "status": {
        "type": "object",
        "properties": {
          "phase": {
            "type": "string",
            "enum": [
              "Pending",
              "Bound",
              "Lost",
              "Released"
            ]
          },
          "connectionString": {
            "type": "string",
            "description": "Connection string written by the ResourceClaimController once provisioned."
          },
          "observedGeneration": {
            "type": "integer"
          },
          "conditions": {
            "type": "array",
            "items": {
              "type": "object",
              "required": [
                "type",
                "status",
                "reason",
                "message",
                "lastTransitionTime"
              ],
              "properties": {
                "type": {
                  "type": "string"
                },
                "status": {
                  "type": "string",
                  "enum": [
                    true,
                    false,
                    "Unknown"
                  ]
                },
                "reason": {
                  "type": "string"
                },
                "message": {
                  "type": "string"
                },
                "lastTransitionTime": {
                  "type": "string",
                  "format": "date-time"
                }
              }
            }
          }
        }
      }
    }
  },
  Runbook: {
    "type": "object",
    "required": [
      "spec"
    ],
    "properties": {
      "apiVersion": {
        "type": "string"
      },
      "kind": {
        "type": "string"
      },
      "metadata": {
        "type": "object"
      },
      "spec": {
        "type": "object",
        "required": [
          "steps"
        ],
        "properties": {
          "description": {
            "type": "string"
          },
          "timeoutSeconds": {
            "type": "integer",
            "minimum": 1,
            "default": 600,
            "description": "Execution timeout in seconds."
          },
          "parameters": {
            "type": "array",
            "items": {
              "type": "object",
              "required": [
                "name"
              ],
              "properties": {
                "name": {
                  "type": "string"
                },
                "description": {
                  "type": "string"
                },
                "type": {
                  "type": "string",
                  "enum": [
                    "string",
                    "integer",
                    "boolean"
                  ],
                  "default": "string"
                },
                "default": {
                  "x-kubernetes-preserve-unknown-fields": true
                },
                "required": {
                  "type": "boolean"
                }
              }
            }
          },
          "steps": {
            "type": "array",
            "minItems": 1,
            "items": {
              "type": "object",
              "required": [
                "type",
                "name"
              ],
              "oneOf": [
                {
                  "properties": {
                    "type": {
                      "type": "string",
                      "enum": [
                        "Wait"
                      ]
                    },
                    "name": {
                      "type": "string"
                    },
                    "description": {
                      "type": "string"
                    },
                    "durationSeconds": {
                      "type": "integer",
                      "minimum": 1
                    }
                  },
                  "required": [
                    "type",
                    "name",
                    "durationSeconds"
                  ]
                },
                {
                  "properties": {
                    "type": {
                      "type": "string",
                      "enum": [
                        "Scale"
                      ]
                    },
                    "name": {
                      "type": "string"
                    },
                    "description": {
                      "type": "string"
                    },
                    "targetRef": {
                      "type": "object",
                      "required": [
                        "kind",
                        "name"
                      ],
                      "properties": {
                        "kind": {
                          "type": "string"
                        },
                        "name": {
                          "type": "string"
                        },
                        "namespace": {
                          "type": "string"
                        }
                      }
                    },
                    "replicas": {
                      "type": "integer",
                      "minimum": 0
                    }
                  },
                  "required": [
                    "type",
                    "name",
                    "targetRef",
                    "replicas"
                  ]
                },
                {
                  "properties": {
                    "type": {
                      "type": "string",
                      "enum": [
                        "HTTP"
                      ]
                    },
                    "name": {
                      "type": "string"
                    },
                    "description": {
                      "type": "string"
                    },
                    "url": {
                      "type": "string",
                      "format": "uri"
                    },
                    "method": {
                      "type": "string",
                      "enum": [
                        "GET",
                        "POST",
                        "PUT",
                        "DELETE",
                        "PATCH"
                      ],
                      "default": "GET"
                    },
                    "headers": {
                      "type": "object",
                      "additionalProperties": {
                        "type": "string"
                      }
                    },
                    "body": {
                      "type": "string"
                    },
                    "expectedStatusCode": {
                      "type": "integer",
                      "minimum": 100,
                      "maximum": 599
                    }
                  },
                  "required": [
                    "type",
                    "name",
                    "url"
                  ]
                },
                {
                  "properties": {
                    "type": {
                      "type": "string",
                      "enum": [
                        "Kubectl"
                      ]
                    },
                    "name": {
                      "type": "string"
                    },
                    "description": {
                      "type": "string"
                    },
                    "command": {
                      "type": "string"
                    },
                    "namespace": {
                      "type": "string"
                    },
                    "serviceAccountRef": {
                      "type": "string"
                    }
                  },
                  "required": [
                    "type",
                    "name",
                    "command"
                  ]
                },
                {
                  "properties": {
                    "type": {
                      "type": "string",
                      "enum": [
                        "Conditional"
                      ]
                    },
                    "name": {
                      "type": "string"
                    },
                    "description": {
                      "type": "string"
                    },
                    "condition": {
                      "type": "string"
                    },
                    "ifTrue": {
                      "type": "array",
                      "items": {
                        "type": "string"
                      }
                    },
                    "ifFalse": {
                      "type": "array",
                      "items": {
                        "type": "string"
                      }
                    }
                  },
                  "required": [
                    "type",
                    "name",
                    "condition",
                    "ifTrue"
                  ]
                }
              ],
              "properties": {
                "type": {
                  "type": "string"
                },
                "name": {
                  "type": "string"
                }
              }
            }
          }
        }
      },
      "status": {
        "type": "object",
        "properties": {
          "observedGeneration": {
            "type": "integer"
          },
          "conditions": {
            "type": "array",
            "items": {
              "type": "object",
              "x-kubernetes-preserve-unknown-fields": true
            }
          }
        }
      }
    }
  },
  RunbookExecution: {
    "type": "object",
    "required": [
      "spec"
    ],
    "properties": {
      "apiVersion": {
        "type": "string"
      },
      "kind": {
        "type": "string"
      },
      "metadata": {
        "type": "object"
      },
      "spec": {
        "type": "object",
        "required": [
          "runbookRef"
        ],
        "properties": {
          "runbookRef": {
            "type": "object",
            "required": [
              "name"
            ],
            "properties": {
              "name": {
                "type": "string"
              },
              "namespace": {
                "type": "string"
              }
            }
          },
          "inputs": {
            "type": "object",
            "description": "Input values mapped to Runbook parameters.",
            "additionalProperties": {
              "x-kubernetes-preserve-unknown-fields": true
            }
          },
          "triggerSource": {
            "type": "object",
            "required": [
              "type"
            ],
            "properties": {
              "type": {
                "type": "string",
                "enum": [
                  "Manual",
                  "AlertRule",
                  "Schedule",
                  "Webhook"
                ]
              },
              "ref": {
                "type": "object",
                "x-kubernetes-preserve-unknown-fields": true
              },
              "triggeredBy": {
                "type": "string"
              }
            }
          },
          "timeoutSeconds": {
            "type": "integer",
            "minimum": 1,
            "description": "Override Runbook.spec.timeoutSeconds for this execution."
          }
        }
      },
      "status": {
        "type": "object",
        "properties": {
          "phase": {
            "type": "string",
            "enum": [
              "Pending",
              "Running",
              "Succeeded",
              "Failed",
              "Aborted"
            ]
          },
          "observedGeneration": {
            "type": "integer"
          },
          "currentStep": {
            "type": "string",
            "description": "Name of the currently-executing step."
          },
          "currentStepIndex": {
            "type": "integer",
            "minimum": 0
          },
          "stepResults": {
            "type": "array",
            "items": {
              "type": "object",
              "required": [
                "stepName",
                "phase"
              ],
              "properties": {
                "stepName": {
                  "type": "string"
                },
                "phase": {
                  "type": "string",
                  "enum": [
                    "Pending",
                    "Running",
                    "Succeeded",
                    "Failed",
                    "Skipped"
                  ]
                },
                "startedAt": {
                  "type": "string",
                  "format": "date-time"
                },
                "completedAt": {
                  "type": "string",
                  "format": "date-time"
                },
                "output": {
                  "type": "string"
                },
                "error": {
                  "type": "string"
                }
              }
            }
          },
          "startedAt": {
            "type": "string",
            "format": "date-time"
          },
          "completedAt": {
            "type": "string",
            "format": "date-time"
          },
          "message": {
            "type": "string"
          },
          "conditions": {
            "type": "array",
            "items": {
              "type": "object",
              "required": [
                "type",
                "status",
                "reason",
                "message",
                "lastTransitionTime"
              ],
              "properties": {
                "type": {
                  "type": "string"
                },
                "status": {
                  "type": "string",
                  "enum": [
                    true,
                    false,
                    "Unknown"
                  ]
                },
                "reason": {
                  "type": "string"
                },
                "message": {
                  "type": "string"
                },
                "lastTransitionTime": {
                  "type": "string",
                  "format": "date-time"
                }
              }
            }
          }
        }
      }
    }
  },
  ScalingPolicy: {
    "type": "object",
    "required": [
      "spec"
    ],
    "properties": {
      "apiVersion": {
        "type": "string"
      },
      "kind": {
        "type": "string"
      },
      "metadata": {
        "type": "object"
      },
      "spec": {
        "type": "object",
        "required": [
          "targetRef",
          "maxReplicas"
        ],
        "properties": {
          "targetRef": {
            "type": "object",
            "required": [
              "kind",
              "name"
            ],
            "properties": {
              "apiVersion": {
                "type": "string"
              },
              "kind": {
                "type": "string"
              },
              "name": {
                "type": "string"
              },
              "namespace": {
                "type": "string"
              }
            }
          },
          "minReplicas": {
            "type": "integer",
            "minimum": 0,
            "default": 1,
            "description": "Minimum number of replicas. Default 1."
          },
          "maxReplicas": {
            "type": "integer",
            "minimum": 1,
            "description": "Maximum number of replicas."
          },
          "metrics": {
            "type": "array",
            "description": "Metrics to drive scaling decisions.",
            "items": {
              "type": "object",
              "required": [
                "type"
              ],
              "properties": {
                "type": {
                  "type": "string",
                  "enum": [
                    "Resource",
                    "External",
                    "Object"
                  ]
                },
                "resource": {
                  "type": "object",
                  "x-kubernetes-preserve-unknown-fields": true
                },
                "external": {
                  "type": "object",
                  "x-kubernetes-preserve-unknown-fields": true
                },
                "object": {
                  "type": "object",
                  "x-kubernetes-preserve-unknown-fields": true
                }
              }
            }
          },
          "behavior": {
            "type": "object",
            "description": "Scaling behavior configuration (mirrors HPA behavior).",
            "properties": {
              "scaleUp": {
                "type": "object",
                "x-kubernetes-preserve-unknown-fields": true
              },
              "scaleDown": {
                "type": "object",
                "x-kubernetes-preserve-unknown-fields": true
              }
            }
          }
        }
      },
      "status": {
        "type": "object",
        "properties": {
          "phase": {
            "type": "string",
            "enum": [
              "Pending",
              "Provisioning",
              "Ready",
              "Failed",
              "Terminating"
            ]
          },
          "observedGeneration": {
            "type": "integer"
          },
          "currentReplicas": {
            "type": "integer"
          },
          "desiredReplicas": {
            "type": "integer"
          },
          "hpaRef": {
            "type": "object",
            "properties": {
              "name": {
                "type": "string"
              }
            }
          },
          "conditions": {
            "type": "array",
            "items": {
              "type": "object",
              "required": [
                "type",
                "status",
                "reason",
                "message",
                "lastTransitionTime"
              ],
              "properties": {
                "type": {
                  "type": "string"
                },
                "status": {
                  "type": "string",
                  "enum": [
                    true,
                    false,
                    "Unknown"
                  ]
                },
                "reason": {
                  "type": "string"
                },
                "message": {
                  "type": "string"
                },
                "lastTransitionTime": {
                  "type": "string",
                  "format": "date-time"
                }
              }
            }
          }
        }
      }
    }
  },
  Workload: {
    "type": "object",
    "required": [
      "spec"
    ],
    "properties": {
      "apiVersion": {
        "type": "string"
      },
      "kind": {
        "type": "string"
      },
      "metadata": {
        "type": "object"
      },
      "spec": {
        "type": "object",
        "required": [
          "image"
        ],
        "properties": {
          "image": {
            "type": "string",
            "description": "Container image reference, e.g. \"my-app:1.2.3\"."
          },
          "command": {
            "type": "array",
            "items": {
              "type": "string"
            }
          },
          "args": {
            "type": "array",
            "items": {
              "type": "string"
            }
          },
          "replicas": {
            "type": "integer",
            "minimum": 0,
            "default": 1
          },
          "kind": {
            "type": "string",
            "enum": [
              "service",
              "statefulService",
              "oneShot",
              "cron"
            ],
            "default": "service",
            "description": "Workload execution kind: service (Deployment), statefulService (StatefulSet), oneShot (Job), cron (CronJob)."
          },
          "schedule": {
            "type": "string",
            "description": "Cron schedule expression. Required when kind=cron."
          },
          "concurrencyPolicy": {
            "type": "string",
            "enum": [
              "Allow",
              "Forbid",
              "Replace"
            ],
            "default": "Forbid",
            "description": "CronJob concurrency policy. Only applicable when kind=cron."
          },
          "stateful": {
            "type": "boolean",
            "description": "[DEPRECATED] Use kind=statefulService instead. Kept for v1alpha1 back-compat."
          },
          "env": {
            "type": "array",
            "items": {
              "type": "object",
              "required": [
                "name"
              ],
              "properties": {
                "name": {
                  "type": "string"
                },
                "value": {
                  "type": "string"
                },
                "valueFrom": {
                  "type": "object",
                  "x-kubernetes-preserve-unknown-fields": true
                }
              }
            }
          },
          "envFrom": {
            "type": "array",
            "items": {
              "type": "object",
              "x-kubernetes-preserve-unknown-fields": true
            }
          },
          "resources": {
            "type": "object",
            "properties": {
              "requests": {
                "type": "object",
                "properties": {
                  "cpu": {
                    "type": "string"
                  },
                  "memory": {
                    "type": "string"
                  }
                }
              },
              "limits": {
                "type": "object",
                "properties": {
                  "cpu": {
                    "type": "string"
                  },
                  "memory": {
                    "type": "string"
                  }
                }
              }
            }
          },
          "terminationGracePeriodSeconds": {
            "type": "integer",
            "minimum": 0
          },
          "probes": {
            "type": "object",
            "x-kubernetes-preserve-unknown-fields": true
          },
          "storage": {
            "type": "object",
            "x-kubernetes-preserve-unknown-fields": true
          },
          "availability": {
            "type": "object",
            "description": "PodDisruptionBudget configuration.",
            "properties": {
              "minAvailable": {
                "x-kubernetes-int-or-string": true
              },
              "maxUnavailable": {
                "x-kubernetes-int-or-string": true
              }
            }
          },
          "placement": {
            "type": "object",
            "description": "Pod scheduling preferences.",
            "properties": {
              "zoneSpread": {
                "type": "boolean",
                "description": "Spread Pods across topology.kubernetes.io/zone."
              },
              "antiAffinity": {
                "type": "string",
                "enum": [
                  "hard",
                  "soft"
                ],
                "description": "Pod anti-affinity mode. hard=requiredDuringScheduling, soft=preferred."
              }
            }
          }
        }
      },
      "status": {
        "type": "object",
        "properties": {
          "observedGeneration": {
            "type": "integer"
          },
          "childRef": {
            "type": "object",
            "properties": {
              "kind": {
                "type": "string"
              },
              "name": {
                "type": "string"
              }
            }
          },
          "conditions": {
            "type": "array",
            "items": {
              "type": "object",
              "required": [
                "type",
                "status",
                "reason",
                "message",
                "lastTransitionTime"
              ],
              "properties": {
                "type": {
                  "type": "string"
                },
                "status": {
                  "type": "string",
                  "enum": [
                    true,
                    false,
                    "Unknown"
                  ]
                },
                "reason": {
                  "type": "string"
                },
                "message": {
                  "type": "string"
                },
                "lastTransitionTime": {
                  "type": "string",
                  "format": "date-time"
                }
              }
            }
          }
        }
      }
    }
  },
};

export function getCrdSchema(kind: CrdKind): unknown {
  return CRD_SCHEMAS[kind];
}
