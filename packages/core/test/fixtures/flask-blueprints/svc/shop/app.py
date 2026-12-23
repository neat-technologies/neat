from flask import Flask

from .config import API_PREFIX
from .views import orders, v1

app = Flask(__name__)
app.register_blueprint(orders, url_prefix=API_PREFIX + "/shop")
app.register_blueprint(v1)


@app.route("/health")
def health():
    return "ok"
