.PHONY: k8s-bootstrap
k8s-bootstrap:
	@echo "Applying shared Kubernetes namespaces..."
	kubectl apply -f ../agent-hub/.planning/k8s/namespaces.yaml
	@echo "Namespaces ready. Run 'tilt up' to deploy distributed-core."
