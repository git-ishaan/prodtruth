import time


class Reconciler:
    def run(self, batch):
        for item in batch:
            self.reconcile(item)

    def reconcile(self, item):
        if not item:
            raise ValueError("empty item")
        return item


def monthly_report():
    return time.time()
