"""Training worker: runs one ultralytics training in its own process.

Started by ``labeler.run_training`` as
    python -u train_worker.py '<json params>'
so the data-loader worker processes and training memory live outside the web
server, and Cancel can simply terminate this process.

Port of CustomLabeler ``train_test.py`` (same ``model.train`` settings; the
values now come from the GUI instead of being hard-coded / read from .env).
"""

import json
import sys


def main():
    """
    Parse the JSON parameters from argv[1] and train.

    Params (all from the GUI, see ``labeler.run_training``):
        weights (str): Base weights path.
        data (str): Dataset YAML path.
        epochs, patience, batch, imgsz, workers (int); dropout (float).
        project (str), name (str): Output folder ``project/name``.
        device (str): "" for the ultralytics default, else "cpu", "mps", "0", ...

    Prints ``JVS_RUN_DIR=<folder>`` when done so the server knows where the
    weights are.
    """
    p = json.loads(sys.argv[1])
    from ultralytics import YOLO

    model = YOLO(p["weights"])
    kwargs = dict(
        data=p["data"],
        epochs=p["epochs"],
        patience=p["patience"],
        batch=p["batch"],
        workers=p["workers"],
        imgsz=p["imgsz"],
        dropout=p["dropout"],
        augment=True,
        project=p["project"],
        name=p["name"],
        exist_ok=False,
    )
    if p.get("device"):
        kwargs["device"] = p["device"]
    model.train(**kwargs)
    save_dir = getattr(getattr(model, "trainer", None), "save_dir", None)
    if save_dir:
        print(f"JVS_RUN_DIR={save_dir}", flush=True)


if __name__ == "__main__":
    main()
